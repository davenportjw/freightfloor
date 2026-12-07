import { describe, expect, it, vi } from 'vitest';
import type { SimEvent } from '@warehouse/sim';
import { eventCue, hornCue } from '../../src/audio/audioParams.js';
import { Soundscape } from '../../src/audio/soundscape.js';

describe('Wave 1 Procedural Horns & Event Audio Cues', () => {
  it('synthesizes 4 distinct zero-asset procedural horns and falls back gracefully to beep', () => {
    const ids = ['beep', 'airhorn', 'cleanroom_chime', 'synth_fanfare'] as const;
    const cues = ids.map((id) => hornCue(id));

    // Every horn has a unique kind and non-empty tone list.
    expect(new Set(cues.map((c) => c.kind)).size).toBe(4);
    for (const cue of cues) {
      expect(cue.tones.length).toBeGreaterThanOrEqual(2);
      for (const t of cue.tones) {
        expect(t.freqHz).toBeGreaterThan(20);
        expect(t.durationSec).toBeGreaterThan(0.02);
        expect(t.gain).toBeGreaterThan(0);
      }
    }

    // Airhorn includes pneumatic noise burst; unknown id falls back to standard beep.
    expect(hornCue('airhorn').noise).toBeDefined();
    expect(hornCue('unknown_horn_id')).toEqual(hornCue('beep'));
  });

  it('maps near_miss_boost, scrape, crisis_start, buzzer_beater, and honk in eventCue', () => {
    const mk = (type: string, extra: Record<string, unknown> = {}): SimEvent => ({
      t: 100,
      type,
      text: '',
      vid: 'H1',
      ...extra,
    });

    const nearMiss = eventCue(mk('near_miss_boost'), 'H1');
    expect(nearMiss?.kind).toBe('near_miss_boost');
    expect(nearMiss?.noise).toBeDefined();
    expect(eventCue(mk('near_miss_boost', { vid: 'V2' }), 'H1')).toBeNull();

    const scrape = eventCue(mk('scrape'), 'H1');
    expect(scrape?.kind).toBe('scrape');
    expect(scrape?.noise).toBeDefined();

    // crisis_start and crisis_end are floor-wide (audible with or without vid / myVid)
    const crisis = eventCue({ t: 100, type: 'crisis_start', text: 'Brownout!' }, null);
    expect(crisis?.kind).toBe('crisis_start');
    expect(crisis!.tones.length).toBeGreaterThanOrEqual(4);
    const crisisEnd = eventCue({ t: 140, type: 'crisis_end', text: 'Brownout ended' }, null);
    expect(crisisEnd?.kind).toBe('crisis_end');
    expect(crisisEnd!.tones.length).toBeGreaterThanOrEqual(3);

    const buzzer = eventCue(mk('buzzer_beater'), 'H1');
    expect(buzzer?.kind).toBe('buzzer_beater');
    expect(buzzer!.tones.length).toBeGreaterThanOrEqual(4);

    // honk routes to hornCue (full gain for self, attenuated for peer)
    const selfHonk = eventCue(mk('honk', { horn: 'synth_fanfare' }), 'H1');
    const peerHonk = eventCue(mk('honk', { vid: 'V2', horn: 'synth_fanfare' }), 'H1');
    expect(selfHonk?.kind).toBe('horn_synth_fanfare');
    expect(peerHonk?.kind).toBe('horn_synth_fanfare');
    expect(selfHonk!.tones[0]!.gain).toBeGreaterThan(peerHonk!.tones[0]!.gain);
  });

  it('Soundscape keeps Sound FX default OFF and plays horns safely via playHorn()', () => {
    const s = new Soundscape();
    expect(s.enabled).toBe(false);
    expect(() => s.playHorn('airhorn')).not.toThrow();

    const oscs: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
    const param = () => ({
      value: 0,
      setValueAtTime: vi.fn(),
      setTargetAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    });
    const fakeCtx = {
      state: 'running',
      currentTime: 2.0,
      sampleRate: 44100,
      destination: { connect: vi.fn(), disconnect: vi.fn() },
      resume: vi.fn(async () => {}),
      suspend: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      createGain: vi.fn(() => ({ gain: param(), connect: vi.fn(), disconnect: vi.fn() })),
      createOscillator: vi.fn(() => {
        const node = {
          type: 'sine',
          frequency: param(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null,
        };
        oscs.push(node);
        return node;
      }),
      createBiquadFilter: vi.fn(() => ({
        type: 'lowpass',
        frequency: param(),
        Q: param(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createBuffer: vi.fn((_c: number, len: number) => ({ getChannelData: () => new Float32Array(len) })),
      createBufferSource: vi.fn(() => ({
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      })),
    };

    const live = new Soundscape({ createContext: () => fakeCtx as unknown as AudioContext });
    expect(live.enabled).toBe(false);
    live.unlock();
    live.setEnabled(true);
    const before = oscs.length;
    live.playHorn('cleanroom_chime');
    expect(oscs.length).toBeGreaterThan(before);
    live.destroy();
  });
});
