import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SimEvent } from '@warehouse/sim';
import { DEFAULT_SOUND_VOLUME, Soundscape } from './soundscape.js';

interface FakeParam {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  setTargetAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
}

function makeFakeParam(initial = 0): FakeParam {
  return {
    value: initial,
    setValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
}

function makeFakeAudioContext() {
  const oscillators: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; frequency: FakeParam; type: string; onended: (() => void) | null }> = [];
  const gains: Array<{ gain: FakeParam; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const filters: Array<{ frequency: FakeParam; Q: FakeParam; type: string; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const bufferSources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; buffer: unknown; onended: (() => void) | null }> = [];

  const ctx = {
    state: 'suspended' as 'suspended' | 'running' | 'closed',
    currentTime: 1.0,
    sampleRate: 44100,
    destination: { connect: vi.fn(), disconnect: vi.fn() },
    resume: vi.fn(async () => {
      ctx.state = 'running';
    }),
    suspend: vi.fn(async () => {
      ctx.state = 'suspended';
    }),
    close: vi.fn(async () => {
      ctx.state = 'closed';
    }),
    createGain: vi.fn(() => {
      const node = { gain: makeFakeParam(1), connect: vi.fn(), disconnect: vi.fn() };
      gains.push(node);
      return node;
    }),
    createOscillator: vi.fn(() => {
      const node = {
        type: 'sine',
        frequency: makeFakeParam(440),
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      oscillators.push(node);
      return node;
    }),
    createBiquadFilter: vi.fn(() => {
      const node = {
        type: 'lowpass',
        frequency: makeFakeParam(1000),
        Q: makeFakeParam(1),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      filters.push(node);
      return node;
    }),
    createDynamicsCompressor: vi.fn(() => ({
      threshold: makeFakeParam(-14),
      knee: makeFakeParam(16),
      ratio: makeFakeParam(4),
      attack: makeFakeParam(0.005),
      release: makeFakeParam(0.12),
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createBuffer: vi.fn((_ch: number, len: number) => ({
      getChannelData: () => new Float32Array(len),
    })),
    createBufferSource: vi.fn(() => {
      const node = {
        buffer: null as unknown,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      bufferSources.push(node);
      return node;
    }),
  };

  return { ctx, oscillators, gains, filters, bufferSources };
}

describe('Soundscape (Web Audio lifecycle & safety)', () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  it('starts muted by default with 0.45 volume and is a safe no-op without AudioContext', () => {
    const s = new Soundscape();
    expect(s.enabled).toBe(false);
    expect(s.volume).toBe(DEFAULT_SOUND_VOLUME);
    expect(s.volume).toBe(0.45);

    const ev: SimEvent = { t: 10, type: 'fare', text: '+10', vid: 'H1', rating: 'speedy', combo: 1.5 };
    expect(() => {
      s.unlock();
      s.setEnabled(true);
      s.setVolume(0.8);
      s.updateMotion(4.2, true, 0.5, 100);
      s.playEvent(ev, 'H1');
      s.playRackLift('perfect');
      s.playPickDrop('pick');
      s.playPickDrop('drop');
      s.destroy();
      s.destroy();
    }).not.toThrow();
  });

  it('lazily creates AudioContext only when both enabled and unlocked, then drives motion & cues', () => {
    const fake = makeFakeAudioContext();
    const createContext = vi.fn(() => fake.ctx as unknown as AudioContext);
    const s = new Soundscape({ createContext });

    // Muted unlock does not allocate audio hardware.
    s.unlock();
    expect(createContext).not.toHaveBeenCalled();

    // Enabling after unlock creates & resumes the context.
    s.setEnabled(true);
    expect(createContext).toHaveBeenCalledTimes(1);
    expect(fake.ctx.resume).toHaveBeenCalledTimes(1);
    // 3 persistent continuous oscillators: motor fundamental, motor harmonic, hydraulic mast.
    expect(fake.oscillators).toHaveLength(3);

    // Motion updates drive continuous oscillator params.
    s.updateMotion(4.0, true, 0.8, 100);
    expect(fake.oscillators[0]!.frequency.setTargetAtTime).toHaveBeenCalled();
    expect(fake.oscillators[2]!.frequency.setTargetAtTime).toHaveBeenCalled();

    // One-shot cues spawn transient oscillators and optional noise bursts.
    const oscBefore = fake.oscillators.length;
    s.playRackLift('perfect');
    expect(fake.oscillators.length).toBeGreaterThan(oscBefore);

    const srcBefore = fake.bufferSources.length;
    s.playPickDrop('drop');
    expect(fake.bufferSources.length).toBe(srcBefore + 1);

    // Volume clamping
    s.setVolume(2.5);
    expect(s.volume).toBe(1);
    s.setVolume(-1);
    expect(s.volume).toBe(0);
    s.setVolume(Number.NaN);
    expect(s.volume).toBe(0);

    // Muting suspends the context
    s.setEnabled(false);
    expect(fake.ctx.suspend).toHaveBeenCalledTimes(1);

    // Destroy stops oscillators and closes context cleanly
    s.destroy();
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
    expect(fake.oscillators[0]!.stop).toHaveBeenCalled();
  });

  it('auto-suspends when document.hidden becomes true and resumes on return', () => {
    const listeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      hidden: false,
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        const set = listeners.get(ev) ?? new Set();
        set.add(fn);
        listeners.set(ev, set);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      }),
    };
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });

    const fake = makeFakeAudioContext();
    const s = new Soundscape({
      enabled: true,
      createContext: () => fake.ctx as unknown as AudioContext,
    });

    // Not unlocked yet -> still no AudioContext created!
    expect(fake.ctx.resume).not.toHaveBeenCalled();

    s.unlock();
    expect(fake.ctx.resume).toHaveBeenCalledTimes(1);

    // Hide tab -> suspends
    fakeDoc.hidden = true;
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    expect(fake.ctx.suspend).toHaveBeenCalledTimes(1);

    // Show tab -> resumes
    fakeDoc.hidden = false;
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    expect(fake.ctx.resume).toHaveBeenCalledTimes(2);

    // Destroy cleans up listener
    s.destroy();
    expect(fakeDoc.removeEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });
});
