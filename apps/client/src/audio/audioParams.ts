/**
 * Pure, Node-testable Web Audio synthesis parameter mappers for the Freight Floor soundscape.
 * Zero DOM or AudioContext dependencies so every curve and event cue can be unit-tested cleanly.
 */
import type { RackLiftGrade, SimEvent } from '@warehouse/sim';

export interface MotorAudioParams {
  /** Primary electric traction motor fundamental (Hz). */
  frequencyHz: number;
  /** Inverter harmonic overtone (Hz). */
  harmonicHz: number;
  /** Low-pass filter cutoff (Hz) to keep drive hum warm and non-fatiguing. */
  filterCutoffHz: number;
  /** Subtle normalized gain before master volume scaling (0..1). */
  gain: number;
}

export interface HydraulicAudioParams {
  /** True when the fork mast is actively moving beyond deadzone. */
  active: boolean;
  /** Hydraulic pump/valve whine frequency (Hz). */
  frequencyHz: number;
  /** Filter cutoff (Hz) shaping the mast servo tone. */
  filterCutoffHz: number;
  /** Subtle normalized gain before master volume scaling (0..1). */
  gain: number;
}

export type SynthWave = 'sine' | 'triangle' | 'sawtooth' | 'square';

export interface ToneStep {
  /** Start delay relative to cue trigger (seconds). */
  delaySec: number;
  /** Envelope duration (seconds). */
  durationSec: number;
  /** Starting oscillator frequency (Hz). */
  freqHz: number;
  /** Optional ending frequency for pitch glides (Hz). */
  endFreqHz?: number;
  /** Oscillator waveform. */
  wave: SynthWave;
  /** Peak gain before master volume scaling (0..1). */
  gain: number;
  /** Envelope attack ramp (seconds, defaults to 0.008). */
  attackSec?: number;
  /** Optional low-pass filter cutoff (Hz). */
  filterHz?: number;
}

export interface NoiseBurst {
  /** Start delay relative to cue trigger (seconds). */
  delaySec: number;
  /** Noise burst duration (seconds). */
  durationSec: number;
  /** Filter center or cutoff frequency (Hz). */
  filterHz: number;
  /** Biquad filter topology. */
  filterType: 'lowpass' | 'bandpass' | 'highpass';
  /** Optional filter Q factor. */
  q?: number;
  /** Peak gain before master volume scaling (0..1). */
  gain: number;
}

export type CueKind =
  | 'fare'
  | 'fare_slow'
  | 'precision_stop'
  | 'incident'
  | 'hazard'
  | 'trailer_closer'
  | 'card_done'
  | 'card_failed'
  | 'rack_perfect'
  | 'rack_clean'
  | 'rack_scrape'
  | 'pick'
  | 'drop'
  | 'near_miss_boost'
  | 'drift_boost'
  | 'hydroplane'
  | 'hydroplane_save'
  | 'stack_save'
  | 'bump'
  | 'scrape'
  | 'crisis_start'
  | 'crisis_end'
  | 'buzzer_beater'
  | 'horn_beep'
  | 'horn_airhorn'
  | 'horn_cleanroom_chime'
  | 'horn_synth_fanfare';

export type HornId = 'beep' | 'airhorn' | 'cleanroom_chime' | 'synth_fanfare';

export interface SynthCue {
  kind: CueKind;
  tones: readonly ToneStep[];
  noise?: NoiseBurst;
}

/** Reference top speed used to normalize electric drive pitch (tiles/game-min with boost/perks). */
const MAX_REF_SPEED = 7.5;
const MOTOR_IDLE_SPEED = 0.04;
const HYDRAULIC_DEADZONE = 0.02;

/** Ascending C-major pentatonic chords for combo steps 1..5 (A4 = 440 Hz). */
const PENTATONIC_COMBO_CHORDS: readonly (readonly number[])[] = [
  [523.25, 659.25], // Step 1: C5, E5
  [587.33, 783.99], // Step 2: D5, G5
  [659.25, 783.99, 1046.5], // Step 3: E5, G5, C6
  [783.99, 1046.5, 1318.51], // Step 4: G5, C6, E6
  [880.0, 1046.5, 1318.51, 1567.98], // Step 5: A5, C6, E6, G6
];

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Maps vehicle absolute speed and boost state to smooth electric forklift traction motor params.
 * Silent at rest (<= 0.04) so parked forklifts produce zero background hum.
 */
export function motorParams(speedAbs: number, boosting: boolean): MotorAudioParams {
  const speed = Number.isFinite(speedAbs) ? Math.abs(speedAbs) : 0;
  if (speed <= MOTOR_IDLE_SPEED) {
    return {
      frequencyHz: 72,
      harmonicHz: 144,
      filterCutoffHz: 240,
      gain: 0,
    };
  }
  const norm = clamp((speed - MOTOR_IDLE_SPEED) / (MAX_REF_SPEED - MOTOR_IDLE_SPEED), 0, 1);
  // Gentle concave curve gives responsive low-speed pitch rise without screaming at top speed.
  const curved = Math.pow(norm, 0.78);
  const boostPitch = boosting ? 42 : 0;
  const frequencyHz = Math.round((78 + curved * 156 + boostPitch) * 10) / 10;
  const harmonicHz = Math.round(frequencyHz * (boosting ? 2.5 : 2.0) * 10) / 10;
  const filterCutoffHz = Math.round(280 + curved * 1120 + (boosting ? 420 : 0));
  const gain = Math.round((0.018 + curved * 0.056 + (boosting ? 0.024 : 0)) * 10000) / 10000;
  return {
    frequencyHz,
    harmonicHz,
    filterCutoffHz,
    gain: clamp(gain, 0, 0.11),
  };
}

/**
 * Maps fork lift velocity (signed units/sec; positive = raising, negative = lowering)
 * to hydraulic mast pump/valve whine frequency, filter cutoff, and gain.
 */
export function hydraulicParams(forkDeltaRate: number): HydraulicAudioParams {
  if (!Number.isFinite(forkDeltaRate)) {
    return { active: false, frequencyHz: 320, filterCutoffHz: 700, gain: 0 };
  }
  const rate = Math.abs(forkDeltaRate);
  if (rate < HYDRAULIC_DEADZONE) {
    return { active: false, frequencyHz: 320, filterCutoffHz: 700, gain: 0 };
  }
  const norm = clamp((rate - HYDRAULIC_DEADZONE) / 1.48, 0, 1);
  const raising = forkDeltaRate >= 0;
  const baseHz = raising ? 360 : 275;
  const spanHz = raising ? 250 : 175;
  const frequencyHz = Math.round((baseHz + norm * spanHz) * 10) / 10;
  const filterCutoffHz = Math.round((raising ? 880 : 680) + norm * 720);
  const gain = Math.round((0.014 + norm * 0.044) * 10000) / 10000;
  return {
    active: true,
    frequencyHz,
    filterCutoffHz,
    gain: clamp(gain, 0, 0.065),
  };
}

/** Maps a sim combo multiplier (1.0, 1.2, 1.5, 2.0, >2.0) to a discrete combo step (1..5). */
export function comboMultiplierToStep(combo: number | null | undefined): number {
  if (typeof combo !== 'number' || !Number.isFinite(combo) || combo <= 1.05) return 1;
  if (combo < 1.35) return 2;
  if (combo < 1.75) return 3;
  if (combo < 2.25) return 4;
  return 5;
}

/**
 * Maps delivery combo step (1..5) to pleasant ascending C-major pentatonic chord frequencies (Hz).
 */
export function comboChordHz(comboStep: number): readonly number[] {
  const raw = Number.isFinite(comboStep) ? Math.round(comboStep) : 1;
  const idx = clamp(raw, 1, PENTATONIC_COMBO_CHORDS.length) - 1;
  return PENTATONIC_COMBO_CHORDS[idx]!;
}

/** Typed procedural synth recipe for rack-lift minigame grades. */
export function rackLiftCue(grade: RackLiftGrade): SynthCue {
  switch (grade) {
    case 'perfect':
      return {
        kind: 'rack_perfect',
        tones: [
          { delaySec: 0, durationSec: 0.14, freqHz: 659.25, wave: 'triangle', gain: 0.2, filterHz: 2800 },
          { delaySec: 0.055, durationSec: 0.16, freqHz: 783.99, wave: 'triangle', gain: 0.22, filterHz: 3200 },
          { delaySec: 0.11, durationSec: 0.28, freqHz: 1046.5, wave: 'sine', gain: 0.24 },
          { delaySec: 0.11, durationSec: 0.24, freqHz: 1567.98, wave: 'sine', gain: 0.1 },
        ],
      };
    case 'clean':
      return {
        kind: 'rack_clean',
        tones: [
          { delaySec: 0, durationSec: 0.13, freqHz: 523.25, wave: 'triangle', gain: 0.18, filterHz: 2400 },
          { delaySec: 0.06, durationSec: 0.22, freqHz: 783.99, wave: 'sine', gain: 0.2 },
        ],
      };
    case 'scrape':
      return {
        kind: 'rack_scrape',
        tones: [
          { delaySec: 0, durationSec: 0.16, freqHz: 245, endFreqHz: 148, wave: 'sawtooth', gain: 0.14, filterHz: 920 },
          { delaySec: 0.04, durationSec: 0.14, freqHz: 192, endFreqHz: 118, wave: 'triangle', gain: 0.16, filterHz: 760 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.14,
          filterHz: 1350,
          filterType: 'bandpass',
          q: 2.2,
          gain: 0.14,
        },
      };
  }
}

/** Typed procedural synth recipe for mechanical pallet pick / drop feedback. */
export function pickDropCue(kind: 'pick' | 'drop'): SynthCue {
  if (kind === 'pick') {
    return {
      kind: 'pick',
      tones: [
        { delaySec: 0, durationSec: 0.065, freqHz: 230, endFreqHz: 350, wave: 'triangle', gain: 0.16, attackSec: 0.004, filterHz: 1800 },
        { delaySec: 0.025, durationSec: 0.07, freqHz: 460, endFreqHz: 580, wave: 'sine', gain: 0.1, attackSec: 0.004 },
      ],
      noise: {
        delaySec: 0,
        durationSec: 0.028,
        filterHz: 2100,
        filterType: 'bandpass',
        q: 1.8,
        gain: 0.08,
      },
    };
  }
  return {
    kind: 'drop',
    tones: [
      { delaySec: 0, durationSec: 0.095, freqHz: 155, endFreqHz: 76, wave: 'triangle', gain: 0.22, attackSec: 0.004, filterHz: 640 },
      { delaySec: 0.012, durationSec: 0.055, freqHz: 320, endFreqHz: 240, wave: 'sine', gain: 0.08, attackSec: 0.004 },
    ],
    noise: {
      delaySec: 0,
      durationSec: 0.05,
      filterHz: 480,
      filterType: 'lowpass',
      q: 0.8,
      gain: 0.12,
    },
  };
}

/**
 * Synthesizes 4 distinct zero-asset procedural forklift horns (`beep`, `airhorn`,
 * `cleanroom_chime`, `synth_fanfare`), gracefully falling back to `'beep'` for unknown ids.
 */
export function hornCue(hornId: string): SynthCue {
  switch (hornId) {
    case 'airhorn':
      return {
        kind: 'horn_airhorn',
        tones: [
          { delaySec: 0, durationSec: 0.34, freqHz: 277.18, endFreqHz: 272, wave: 'sawtooth', gain: 0.16, attackSec: 0.014, filterHz: 1650 },
          { delaySec: 0, durationSec: 0.34, freqHz: 349.23, endFreqHz: 344, wave: 'sawtooth', gain: 0.14, attackSec: 0.014, filterHz: 1650 },
          { delaySec: 0.006, durationSec: 0.33, freqHz: 415.3, endFreqHz: 410, wave: 'sawtooth', gain: 0.12, attackSec: 0.016, filterHz: 1750 },
          { delaySec: 0, durationSec: 0.34, freqHz: 279.6, wave: 'triangle', gain: 0.09, attackSec: 0.014, filterHz: 1200 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.28,
          filterHz: 2200,
          filterType: 'bandpass',
          q: 2.0,
          gain: 0.075,
        },
      };

    case 'cleanroom_chime':
      return {
        kind: 'horn_cleanroom_chime',
        tones: [
          { delaySec: 0, durationSec: 0.28, freqHz: 1046.5, wave: 'sine', gain: 0.2, attackSec: 0.006 },
          { delaySec: 0, durationSec: 0.24, freqHz: 2093.0, wave: 'sine', gain: 0.07, attackSec: 0.005 },
          { delaySec: 0.09, durationSec: 0.36, freqHz: 1567.98, wave: 'triangle', gain: 0.19, attackSec: 0.006, filterHz: 4200 },
          { delaySec: 0.09, durationSec: 0.32, freqHz: 3135.96, wave: 'sine', gain: 0.05, attackSec: 0.006 },
        ],
      };

    case 'synth_fanfare':
      return {
        kind: 'horn_synth_fanfare',
        tones: [
          { delaySec: 0, durationSec: 0.11, freqHz: 523.25, wave: 'sawtooth', gain: 0.13, attackSec: 0.006, filterHz: 3200 },
          { delaySec: 0.075, durationSec: 0.11, freqHz: 659.25, wave: 'sawtooth', gain: 0.14, attackSec: 0.006, filterHz: 3400 },
          { delaySec: 0.15, durationSec: 0.12, freqHz: 783.99, wave: 'sawtooth', gain: 0.15, attackSec: 0.006, filterHz: 3600 },
          { delaySec: 0.225, durationSec: 0.32, freqHz: 1046.5, wave: 'triangle', gain: 0.2, attackSec: 0.008, filterHz: 3800 },
          { delaySec: 0.225, durationSec: 0.3, freqHz: 523.25, wave: 'sine', gain: 0.12, attackSec: 0.008 },
        ],
      };

    case 'beep':
    default:
      return {
        kind: 'horn_beep',
        tones: [
          { delaySec: 0, durationSec: 0.085, freqHz: 920, wave: 'square', gain: 0.11, attackSec: 0.004, filterHz: 2600 },
          { delaySec: 0, durationSec: 0.085, freqHz: 924, wave: 'triangle', gain: 0.13, attackSec: 0.004, filterHz: 2600 },
          { delaySec: 0.115, durationSec: 0.09, freqHz: 960, wave: 'square', gain: 0.11, attackSec: 0.004, filterHz: 2600 },
          { delaySec: 0.115, durationSec: 0.09, freqHz: 964, wave: 'triangle', gain: 0.13, attackSec: 0.004, filterHz: 2600 },
        ],
      };
  }
}

function scaleCue(cue: SynthCue, scale: number): SynthCue {
  if (scale >= 0.999) return cue;
  return {
    kind: cue.kind,
    tones: cue.tones.map((t) => ({
      ...t,
      gain: Math.round(t.gain * scale * 1000) / 1000,
    })),
    ...(cue.noise
      ? {
          noise: {
            ...cue.noise,
            gain: Math.round(cue.noise.gain * scale * 1000) / 1000,
          },
        }
      : {}),
  };
}

function isRackLiftGrade(value: unknown): value is RackLiftGrade {
  return value === 'perfect' || value === 'clean' || value === 'scrape';
}

/**
 * Maps a SimEvent (`fare`, `precision_stop`, `incident`, `hazard`, `trailer_closer`, `card`)
 * or a rack-lift grade (`perfect` | `clean` | `scrape`) to a typed procedural synth cue recipe.
 * Returns null when the event does not belong to `myVid` or has no audio cue.
 */
export function eventCue(ev: SimEvent | RackLiftGrade, myVid: string | null): SynthCue | null {
  if (typeof ev === 'string') {
    return isRackLiftGrade(ev) ? rackLiftCue(ev) : null;
  }

  const vid = typeof ev.vid === 'string' ? ev.vid : null;

  // Floor-wide crisis start klaxon (audible across the shift floor regardless of vid).
  if (ev.type === 'crisis_start') {
    return {
      kind: 'crisis_start',
      tones: [
        { delaySec: 0, durationSec: 0.16, freqHz: 440, wave: 'triangle', gain: 0.18, attackSec: 0.008, filterHz: 1900 },
        { delaySec: 0, durationSec: 0.16, freqHz: 442, wave: 'sawtooth', gain: 0.07, attackSec: 0.008, filterHz: 1400 },
        { delaySec: 0.18, durationSec: 0.18, freqHz: 587.33, wave: 'triangle', gain: 0.19, attackSec: 0.008, filterHz: 2100 },
        { delaySec: 0.38, durationSec: 0.16, freqHz: 440, wave: 'triangle', gain: 0.17, attackSec: 0.008, filterHz: 1900 },
        { delaySec: 0.56, durationSec: 0.22, freqHz: 587.33, wave: 'triangle', gain: 0.2, attackSec: 0.008, filterHz: 2100 },
      ],
    };
  }

  // Floor-wide crisis all-clear resolution chime (audible regardless of vid).
  if (ev.type === 'crisis_end') {
    return {
      kind: 'crisis_end',
      tones: [
        { delaySec: 0, durationSec: 0.14, freqHz: 523.25, wave: 'triangle', gain: 0.14, attackSec: 0.008, filterHz: 2600 },
        { delaySec: 0.09, durationSec: 0.16, freqHz: 659.25, wave: 'triangle', gain: 0.15, attackSec: 0.008, filterHz: 2800 },
        { delaySec: 0.18, durationSec: 0.24, freqHz: 783.99, wave: 'sine', gain: 0.16, attackSec: 0.008 },
      ],
    };
  }

  // Horn honk event (routes to hornCue; slightly softer when triggered by another driver).
  if (ev.type === 'honk') {
    const hornId =
      typeof ev.horn === 'string'
        ? ev.horn
        : typeof ev.hornId === 'string'
          ? ev.hornId
          : 'beep';
    const isForeign = Boolean(vid && myVid && vid !== myVid);
    return scaleCue(hornCue(hornId), isForeign ? 0.65 : 1);
  }

  if (!myVid) return null;

  if (ev.type === 'incident') {
    const isAtFault = vid === myVid;
    const isVictim = typeof ev.victim === 'string' && ev.victim === myVid;
    if (!isAtFault && !isVictim) return null;
    const scale = isAtFault || ev.victimAtFault === true ? 1 : 0.65;
    return {
      kind: 'incident',
      tones: [
        {
          delaySec: 0,
          durationSec: 0.2,
          freqHz: 118,
          endFreqHz: 40,
          wave: 'triangle',
          gain: Math.round(0.32 * scale * 1000) / 1000,
          attackSec: 0.003,
          filterHz: 380,
        },
        {
          delaySec: 0.015,
          durationSec: 0.14,
          freqHz: 210,
          endFreqHz: 84,
          wave: 'sawtooth',
          gain: Math.round(0.11 * scale * 1000) / 1000,
          attackSec: 0.003,
          filterHz: 520,
        },
      ],
      noise: {
        delaySec: 0,
        durationSec: 0.15,
        filterHz: 640,
        filterType: 'lowpass',
        q: 1.0,
        gain: Math.round(0.22 * scale * 1000) / 1000,
      },
    };
  }

  if (!vid || vid !== myVid) return null;

  switch (ev.type) {
    case 'fare': {
      const rating = typeof ev.rating === 'string' ? ev.rating : 'normal';
      if (rating === 'slow') {
        return {
          kind: 'fare_slow',
          tones: [
            { delaySec: 0, durationSec: 0.13, freqHz: 392.0, wave: 'sine', gain: 0.15 },
            { delaySec: 0.07, durationSec: 0.18, freqHz: 329.63, wave: 'sine', gain: 0.14 },
          ],
        };
      }
      const combo = typeof ev.combo === 'number' ? ev.combo : 1;
      const baseStep = comboMultiplierToStep(combo);
      const step = rating === 'speedy' ? Math.min(5, baseStep + 1) : baseStep;
      const chord = comboChordHz(step);
      const tones: ToneStep[] = chord.map((freqHz, i) => ({
        delaySec: i * 0.045,
        durationSec: 0.22 + i * 0.03,
        freqHz,
        wave: i === chord.length - 1 ? 'sine' : 'triangle',
        gain: i === 0 ? 0.18 : 0.16,
        filterHz: 3200,
      }));
      return { kind: 'fare', tones };
    }

    case 'precision_stop':
      return {
        kind: 'precision_stop',
        tones: [
          { delaySec: 0, durationSec: 0.075, freqHz: 880, endFreqHz: 520, wave: 'sine', gain: 0.12, attackSec: 0.003 },
          { delaySec: 0.06, durationSec: 0.16, freqHz: 783.99, wave: 'triangle', gain: 0.2, filterHz: 3200 },
          { delaySec: 0.12, durationSec: 0.26, freqHz: 1174.66, wave: 'sine', gain: 0.22 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.07,
          filterHz: 2400,
          filterType: 'bandpass',
          q: 3.0,
          gain: 0.09,
        },
      };

    case 'hazard':
      return {
        kind: 'hazard',
        tones: [
          { delaySec: 0, durationSec: 0.22, freqHz: 340, endFreqHz: 165, wave: 'sawtooth', gain: 0.11, filterHz: 960 },
          { delaySec: 0.05, durationSec: 0.18, freqHz: 260, endFreqHz: 140, wave: 'triangle', gain: 0.12, filterHz: 780 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.24,
          filterHz: 1850,
          filterType: 'bandpass',
          q: 2.6,
          gain: 0.16,
        },
      };

    case 'trailer_closer':
      return {
        kind: 'trailer_closer',
        tones: [
          { delaySec: 0, durationSec: 0.15, freqHz: 523.25, wave: 'triangle', gain: 0.2, filterHz: 2800 },
          { delaySec: 0.075, durationSec: 0.16, freqHz: 783.99, wave: 'triangle', gain: 0.21, filterHz: 3200 },
          { delaySec: 0.15, durationSec: 0.32, freqHz: 1046.5, wave: 'sine', gain: 0.25 },
          { delaySec: 0.15, durationSec: 0.28, freqHz: 523.25, wave: 'sine', gain: 0.12 },
        ],
      };

    case 'card': {
      const text = typeof ev.text === 'string' ? ev.text : '';
      if (text.startsWith('Contract done') || text.startsWith('Last Call')) {
        return {
          kind: 'card_done',
          tones: [
            { delaySec: 0, durationSec: 0.13, freqHz: 523.25, wave: 'triangle', gain: 0.17, filterHz: 2600 },
            { delaySec: 0.06, durationSec: 0.14, freqHz: 659.25, wave: 'triangle', gain: 0.18, filterHz: 2800 },
            { delaySec: 0.12, durationSec: 0.16, freqHz: 783.99, wave: 'triangle', gain: 0.19, filterHz: 3200 },
            { delaySec: 0.18, durationSec: 0.3, freqHz: 1046.5, wave: 'sine', gain: 0.22 },
          ],
        };
      }
      if (text.startsWith('Contract failed')) {
        return {
          kind: 'card_failed',
          tones: [
            { delaySec: 0, durationSec: 0.16, freqHz: 329.63, endFreqHz: 293.66, wave: 'triangle', gain: 0.16, filterHz: 1200 },
            { delaySec: 0.12, durationSec: 0.24, freqHz: 261.63, endFreqHz: 220.0, wave: 'sine', gain: 0.17 },
          ],
        };
      }
      return null;
    }

    case 'rack_lift': {
      return isRackLiftGrade(ev.grade) ? rackLiftCue(ev.grade) : null;
    }

    case 'near_miss_boost':
      return {
        kind: 'near_miss_boost',
        tones: [
          { delaySec: 0, durationSec: 0.14, freqHz: 523.25, endFreqHz: 1046.5, wave: 'triangle', gain: 0.17, attackSec: 0.005, filterHz: 3400 },
          { delaySec: 0.065, durationSec: 0.2, freqHz: 1318.51, wave: 'sine', gain: 0.19, attackSec: 0.005 },
          { delaySec: 0.09, durationSec: 0.22, freqHz: 1567.98, wave: 'sine', gain: 0.12, attackSec: 0.005 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.15,
          filterHz: 1950,
          filterType: 'bandpass',
          q: 2.0,
          gain: 0.11,
        },
      };

    case 'drift_boost': {
      const charge =
        typeof ev.charge === 'number' && Number.isFinite(ev.charge) ? clamp(ev.charge, 0.45, 1) : 0.75;
      const pitchBoost = 1 + (charge - 0.45) * 0.22;
      return {
        kind: 'drift_boost',
        tones: [
          {
            delaySec: 0,
            durationSec: 0.13,
            freqHz: Math.round(330 * pitchBoost),
            endFreqHz: Math.round(660 * pitchBoost),
            wave: 'sawtooth',
            gain: 0.13,
            attackSec: 0.005,
            filterHz: 2400,
          },
          {
            delaySec: 0.04,
            durationSec: 0.18,
            freqHz: Math.round(587.33 * pitchBoost),
            endFreqHz: Math.round(880 * pitchBoost),
            wave: 'triangle',
            gain: 0.19,
            attackSec: 0.005,
            filterHz: 3200,
          },
          {
            delaySec: 0.09,
            durationSec: 0.24,
            freqHz: Math.round(1174.66 * pitchBoost),
            wave: 'sine',
            gain: 0.18,
            attackSec: 0.005,
          },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.16,
          filterHz: 2100,
          filterType: 'bandpass',
          q: 1.8,
          gain: 0.12,
        },
      };
    }

    case 'hydroplane':
      return {
        kind: 'hydroplane',
        tones: [
          { delaySec: 0, durationSec: 0.24, freqHz: 360, endFreqHz: 155, wave: 'triangle', gain: 0.14, attackSec: 0.006, filterHz: 1100 },
          { delaySec: 0.03, durationSec: 0.22, freqHz: 510, endFreqHz: 240, wave: 'sine', gain: 0.1, attackSec: 0.008 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.28,
          filterHz: 2600,
          filterType: 'bandpass',
          q: 1.4,
          gain: 0.18,
        },
      };

    case 'hydroplane_save':
      return {
        kind: 'hydroplane_save',
        tones: [
          { delaySec: 0, durationSec: 0.12, freqHz: 523.25, wave: 'triangle', gain: 0.16, attackSec: 0.005, filterHz: 2800 },
          { delaySec: 0.055, durationSec: 0.14, freqHz: 659.25, wave: 'triangle', gain: 0.18, attackSec: 0.005, filterHz: 3000 },
          { delaySec: 0.11, durationSec: 0.24, freqHz: 1046.5, wave: 'sine', gain: 0.21, attackSec: 0.005 },
        ],
      };

    case 'stack_save':
      return {
        kind: 'stack_save',
        tones: [
          { delaySec: 0, durationSec: 0.11, freqHz: 587.33, wave: 'triangle', gain: 0.17, attackSec: 0.005, filterHz: 2600 },
          { delaySec: 0.06, durationSec: 0.2, freqHz: 880.0, wave: 'sine', gain: 0.2, attackSec: 0.005 },
          { delaySec: 0.06, durationSec: 0.16, freqHz: 1318.51, wave: 'sine', gain: 0.09, attackSec: 0.005 },
        ],
      };

    case 'bump': {
      const intensity =
        typeof ev.intensity === 'number' && Number.isFinite(ev.intensity) ? clamp(ev.intensity, 0.25, 1) : 0.6;
      return {
        kind: 'bump',
        tones: [
          {
            delaySec: 0,
            durationSec: 0.11,
            freqHz: 145,
            endFreqHz: 62,
            wave: 'triangle',
            gain: Math.round(0.22 * intensity * 1000) / 1000,
            attackSec: 0.003,
            filterHz: 420,
          },
          {
            delaySec: 0.025,
            durationSec: 0.08,
            freqHz: 112,
            endFreqHz: 168,
            wave: 'sine',
            gain: Math.round(0.11 * intensity * 1000) / 1000,
            attackSec: 0.004,
          },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.06,
          filterHz: 520,
          filterType: 'lowpass',
          q: 0.9,
          gain: Math.round(0.12 * intensity * 1000) / 1000,
        },
      };
    }

    case 'scrape':
      return {
        kind: 'scrape',
        tones: [
          { delaySec: 0, durationSec: 0.13, freqHz: 285, endFreqHz: 140, wave: 'sawtooth', gain: 0.13, attackSec: 0.003, filterHz: 1100 },
          { delaySec: 0.025, durationSec: 0.11, freqHz: 215, endFreqHz: 120, wave: 'triangle', gain: 0.12, attackSec: 0.003, filterHz: 850 },
        ],
        noise: {
          delaySec: 0,
          durationSec: 0.115,
          filterHz: 2250,
          filterType: 'bandpass',
          q: 3.2,
          gain: 0.14,
        },
      };

    case 'buzzer_beater':
      return {
        kind: 'buzzer_beater',
        tones: [
          { delaySec: 0, durationSec: 0.16, freqHz: 523.25, wave: 'triangle', gain: 0.18, filterHz: 3000 },
          { delaySec: 0.055, durationSec: 0.18, freqHz: 659.25, wave: 'triangle', gain: 0.19, filterHz: 3200 },
          { delaySec: 0.11, durationSec: 0.2, freqHz: 783.99, wave: 'triangle', gain: 0.2, filterHz: 3400 },
          { delaySec: 0.165, durationSec: 0.36, freqHz: 1046.5, wave: 'sine', gain: 0.24 },
          { delaySec: 0.165, durationSec: 0.34, freqHz: 1174.66, wave: 'sine', gain: 0.13 },
          { delaySec: 0.165, durationSec: 0.34, freqHz: 523.25, wave: 'sine', gain: 0.12 },
        ],
      };

    default:
      return null;
  }
}
