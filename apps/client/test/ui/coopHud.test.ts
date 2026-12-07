import { describe, expect, it, vi } from 'vitest';
import type { CoopMutatorId, CoopWaveState } from '@warehouse/protocol';
import {
  COOP_MUTATOR_SHORT_LABELS,
  buildCoopHudViewModel,
  coopHudPhase,
  formatWaveClock,
  mountCoopHud,
} from '../../src/ui/coopHud.js';

class MiniText {
  constructor(public raw: string) {}
  get textContent(): string {
    return this.raw;
  }
}

class MiniEl {
  tagName: string;
  className = '';
  title = '';
  hidden = false;
  disabled = false;
  type = '';
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
  };
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  children: Array<MiniEl | MiniText> = [];
  replaceCount = 0;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    this.children = v ? [new MiniText(String(v))] : [];
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  append(...nodes: Array<MiniEl | MiniText | string>): void {
    for (const n of nodes) {
      this.children.push(typeof n === 'string' ? new MiniText(n) : n);
    }
  }

  replaceChildren(...nodes: Array<MiniEl | MiniText | string>): void {
    this.replaceCount++;
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) {
      fn({ target: this, stopPropagation() {}, preventDefault() {} });
    }
  }

  queryAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (n: MiniEl | MiniText) => {
      if (n instanceof MiniEl) {
        if (pred(n)) out.push(n);
        for (const c of n.children) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function withFakeDom(fn: () => void): void {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (text: string) => new MiniText(text),
  };
  try {
    fn();
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
  }
}

function sampleActiveWave(overrides: Partial<CoopWaveState> = {}): CoopWaveState {
  return {
    active: true,
    wave: 2,
    quota: 18,
    delivered: 14,
    waveStartedAt: 100,
    waveEndsAt: 200,
    intermissionEndsAt: null,
    activeMutators: ['turbo_chargers', 'blackout_2x'],
    voteOptions: [],
    voteCounts: {},
    myVote: null,
    score: 420,
    bestWave: 1,
    failedAt: null,
    ...overrides,
  };
}

describe('Client Co-Op Wave HUD (coopHud)', () => {
  it('formats active wave summary, progress, 2-word mutator chips, and phases cleanly', () => {
    expect(formatWaveClock(42)).toBe('0:42');
    expect(formatWaveClock(90)).toBe('1:30');
    expect(formatWaveClock(0)).toBe('0:00');
    expect(formatWaveClock(-5)).toBe('0:00');

    expect(coopHudPhase(null)).toBe('hidden');
    expect(coopHudPhase(sampleActiveWave())).toBe('active');
    expect(
      coopHudPhase(sampleActiveWave({ intermissionEndsAt: 166, voteOptions: ['double_p0', 'express_docks', 'extra_fork_reach'] })),
    ).toBe('intermission');
    expect(coopHudPhase(sampleActiveWave({ active: false, failedAt: 200 }))).toBe('gameover');

    const vm = buildCoopHudViewModel(sampleActiveWave(), 158);
    expect(vm.summaryLine).toBe('Wave 2 · 14/18 Pallets · 0:42');
    expect(vm.progressPct).toBe(78);
    expect(vm.urgent).toBe(false);
    expect(vm.activeChips.map((c) => c.label)).toEqual(['Turbo Chargers', 'Blackout 2×']);

    // Every mutator short label is plain-English 2 words
    for (const label of Object.values(COOP_MUTATOR_SHORT_LABELS)) {
      expect(label.trim().split(/\s+/)).toHaveLength(2);
    }

    // Urgent flag turns on within 15 s
    expect(buildCoopHudViewModel(sampleActiveWave(), 186).urgent).toBe(true);
  });

  it('keeps active wave DOM stable across 10 Hz ticks without rebuilding children', () => {
    withFakeDom(() => {
      const root = new MiniEl('div');
      const hud = mountCoopHud(root as unknown as HTMLElement, {
        onVote: vi.fn(),
        onStartCoop: vi.fn(),
      });

      expect(root.hidden).toBe(true);
      const wave = sampleActiveWave();
      hud.update(wave, 158);
      expect(root.hidden).toBe(false);
      expect(root.getAttribute('data-coop-phase')).toBe('active');

      const summaryNode = root.queryAll((e) => e.getAttribute('data-role') === 'coop-summary')[0]!;
      expect(summaryNode.textContent).toBe('Wave 2 · 14/18 Pallets · 0:42');
      const initialReplaces = root.replaceCount;

      // 20 ticks at 10 Hz with changing time & deliveries -> zero child replacements
      for (let i = 1; i <= 20; i++) {
        hud.update({ ...wave, delivered: i >= 10 ? 15 : 14 }, 158 + i * 0.1);
      }
      expect(root.replaceCount).toBe(initialReplaces);
      expect(root.queryAll((e) => e.getAttribute('data-role') === 'coop-summary')[0]).toBe(
        summaryNode,
      );
      expect(summaryNode.textContent).toBe('Wave 2 · 15/18 Pallets · 0:40');

      hud.destroy();
    });
  });

  it('renders 3 intermission perk vote cards, handles clicks & 1/2/3 keys, and never clobbers buttons on 10 Hz ticks', () => {
    withFakeDom(() => {
      const root = new MiniEl('div');
      const voted: CoopMutatorId[] = [];
      const hud = mountCoopHud(root as unknown as HTMLElement, {
        onVote: (m) => voted.push(m),
        onStartCoop: vi.fn(),
      });

      const intermission: CoopWaveState = {
        ...sampleActiveWave(),
        delivered: 18,
        intermissionEndsAt: 168,
        voteOptions: ['double_p0', 'express_docks', 'extra_fork_reach'],
        voteCounts: { double_p0: 0, express_docks: 1, extra_fork_reach: 0 },
        myVote: null,
      };

      hud.update(intermission, 160);
      expect(root.getAttribute('data-coop-phase')).toBe('intermission');
      const cardsBefore = root.queryAll((e) => e.getAttribute('data-action') === 'coop-vote');
      expect(cardsBefore).toHaveLength(3);
      const replacesAtIntermission = root.replaceCount;

      // Simulate 15 ticks at 10 Hz with ticking countdown, changing vote counts, and myVote selection
      for (let tick = 1; tick <= 15; tick++) {
        hud.update(
          {
            ...intermission,
            voteCounts: { double_p0: tick >= 5 ? 2 : 0, express_docks: 1, extra_fork_reach: 0 },
            myVote: tick >= 5 ? 'double_p0' : null,
          },
          160 + tick * 0.1,
        );
      }

      // Zero DOM replacements during 10 Hz updates -> buttons are identical instances
      expect(root.replaceCount).toBe(replacesAtIntermission);
      const cardsAfter = root.queryAll((e) => e.getAttribute('data-action') === 'coop-vote');
      expect(cardsAfter[0]).toBe(cardsBefore[0]);
      expect(cardsAfter[1]).toBe(cardsBefore[1]);
      expect(cardsAfter[2]).toBe(cardsBefore[2]);

      // Selected highlight and live tally updated in-place
      expect(cardsAfter[0]!.className).toContain('selected');
      expect(cardsAfter[0]!.getAttribute('aria-pressed')).toBe('true');
      const counts = root.queryAll((e) => e.getAttribute('data-role') === 'coop-vote-count');
      expect(counts[0]!.textContent).toBe('2 votes');
      expect(counts[1]!.textContent).toBe('1 vote');

      // Countdown ring updated in-place
      const countdown = root.queryAll((e) => e.getAttribute('data-role') === 'coop-countdown')[0]!;
      expect(countdown.textContent).toBe('7s');

      // Clicking card 2 fires onVote('express_docks')
      cardsAfter[1]!.click();
      expect(voted).toEqual(['express_docks']);

      // Keyboard 1 / 2 / 3 keys vote cleanly; input targets and modifier keys ignored
      const prevented = vi.fn();
      expect(hud.handleKeyDown({ key: '3', preventDefault: prevented })).toBe(true);
      expect(prevented).toHaveBeenCalledTimes(1);
      expect(voted).toEqual(['express_docks', 'extra_fork_reach']);

      expect(hud.handleKeyDown({ key: '1', ctrlKey: true })).toBe(false);
      expect(hud.handleKeyDown({ key: '1', target: { tagName: 'INPUT' } })).toBe(false);
      expect(voted).toEqual(['express_docks', 'extra_fork_reach']);

      hud.destroy();
    });
  });

  it('renders Wave-over summary chip with Wave reached, Team Score, and Start Wave 1 button', () => {
    withFakeDom(() => {
      const root = new MiniEl('div');
      const onStartCoop = vi.fn();
      const hud = mountCoopHud(root as unknown as HTMLElement, {
        onVote: vi.fn(),
        onStartCoop,
      });

      const failed: CoopWaveState = {
        ...sampleActiveWave(),
        active: false,
        wave: 4,
        score: 1285,
        bestWave: 3,
        failedAt: 200,
      };

      hud.update(failed, 201);
      expect(root.hidden).toBe(false);
      expect(root.getAttribute('data-coop-phase')).toBe('gameover');

      const waveText = root.queryAll((e) => e.getAttribute('data-role') === 'coop-over-wave')[0]!;
      const scoreText = root.queryAll((e) => e.getAttribute('data-role') === 'coop-over-score')[0]!;
      const startBtn = root.queryAll((e) => e.getAttribute('data-action') === 'coop-start')[0]!;

      expect(waveText.textContent).toBe('Wave 4 Reached');
      expect(scoreText.textContent).toBe('Team Score 1,285');
      expect(startBtn.textContent).toBe('Start Wave 1');

      // 10 Hz updates do not clobber the Start Wave 1 button
      const replaces = root.replaceCount;
      hud.update(failed, 202);
      expect(root.replaceCount).toBe(replaces);
      expect(root.queryAll((e) => e.getAttribute('data-action') === 'coop-start')[0]).toBe(startBtn);

      startBtn.click();
      expect(onStartCoop).toHaveBeenCalledTimes(1);

      // Keys 1/2/3 do nothing during gameover
      expect(hud.handleKeyDown({ key: '1' })).toBe(false);

      // Clearing state hides HUD cleanly
      hud.update(null, 205);
      expect(root.hidden).toBe(true);

      hud.destroy();
    });
  });
});
