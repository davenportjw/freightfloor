/**
 * Unified Mode Picker & Floor Trials progress/custom persistence unit tests.
 */
import { describe, expect, it, vi } from 'vitest';
import { ALL_TRIAL_LEVELS, encodeTrialShareCode, trialLevel, weeklyFeaturedTrialFor } from '@warehouse/sim';
import {
  GAME_MODE_CATALOG,
  mountModePicker,
  readTrialsModeStats,
  type GameModeId,
} from '../../src/ui/modePicker.js';
import {
  TRIAL_PROGRESS_STORE_KEY,
  bestMedalFor,
  loadSavedCustomTrials,
  loadTrialProgress,
  mergeTrialWin,
  removeCustomTrialCode,
  saveCustomTrialCode,
  saveTrialProgress,
  summarizeTrialProgress,
} from '../../src/trials/progress.js';

function memStorage(init: Record<string, string> = {}) {
  const m = new Map<string, string>(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      m.set(k, v);
    },
    m,
  };
}

class MiniText {
  constructor(public textContent: string) {}
}

class MiniEl {
  readonly tagName: string;
  className = '';
  title = '';
  hidden = false;
  disabled = false;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
  };
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  children: Array<MiniEl | MiniText> = [];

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
    for (const n of nodes) this.children.push(typeof n === 'string' ? new MiniText(n) : n);
  }
  replaceChildren(...nodes: Array<MiniEl | MiniText | string>): void {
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

function withMiniDom<T>(fn: () => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (text: string) => new MiniText(text),
  };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }
}

describe('Floor Trials progress & custom share code storage', () => {
  it('merges wins without downgrading platinum medals and summarizes all 4 regional site packs', () => {
    const storage = memStorage({
      [TRIAL_PROGRESS_STORE_KEY]: JSON.stringify({
        'first-lift': { stars: 3, time: 9.0, medal: 'platinum' },
        'double-stack': { stars: 2, time: 20.0 }, // legacy record without explicit medal
        'slc-1': { stars: 3, time: 18.0, medal: 'platinum' },
        'phx-1': { stars: 3, time: 21.0, medal: 'gold' },
        'abq-1': { stars: 1, time: 45.0, medal: 'bronze' },
      }),
    });

    const loaded = loadTrialProgress(storage);
    expect(bestMedalFor(loaded['first-lift'])).toBe('platinum');
    expect(bestMedalFor(loaded['double-stack'])).toBe('silver');

    // A slower gold run must not downgrade a stored platinum medal.
    const unchanged = mergeTrialWin(loaded, 'first-lift', 3, 12.0, 'gold');
    expect(unchanged.improved).toBe(false);
    expect(unchanged.next['first-lift'].medal).toBe('platinum');

    // Upgrading gold to platinum succeeds.
    const upgraded = mergeTrialWin(loaded, 'phx-1', 3, 16.0, 'platinum');
    expect(upgraded.improved).toBe(true);
    expect(upgraded.next['phx-1'].medal).toBe('platinum');
    saveTrialProgress(storage, upgraded.next);

    const summary = summarizeTrialProgress(storage);
    expect(summary.totalLevels).toBe(ALL_TRIAL_LEVELS.length);
    expect(summary.totalStars).toBe(108);
    expect(summary.earnedStars).toBe(12); // 3+2 (DEN) + 3 (SLC) + 3 (PHX) + 1 (ABQ)
    expect(summary.platinumCount).toBe(3); // first-lift, slc-1, phx-1
    expect(summary.byPack['den-1']).toEqual({ earnedStars: 5, totalStars: 54, platinumCount: 1, totalLevels: 18 });
    expect(summary.byPack['slc-2']).toEqual({ earnedStars: 3, totalStars: 18, platinumCount: 1, totalLevels: 6 });
    expect(summary.byPack['phx-3']).toEqual({ earnedStars: 3, totalStars: 18, platinumCount: 1, totalLevels: 6 });
    expect(summary.byPack['abq-4']).toEqual({ earnedStars: 1, totalStars: 18, platinumCount: 0, totalLevels: 6 });
  });

  it('saves, dedupes, and removes custom trial share codes safely', () => {
    const storage = memStorage();
    const slcCode = encodeTrialShareCode(trialLevel('slc-2')!);
    const phxCode = encodeTrialShareCode(trialLevel('phx-3')!);

    const after1 = saveCustomTrialCode(storage, slcCode);
    expect(after1).toHaveLength(1);
    expect(after1[0].level.siteId).toBe('slc-2');

    // Re-saving same code dedupes cleanly; saving another prepends it.
    saveCustomTrialCode(storage, slcCode);
    const after2 = saveCustomTrialCode(storage, phxCode);
    expect(after2).toHaveLength(2);
    expect(after2[0].level.siteId).toBe('phx-3');

    // Invalid code is ignored cleanly.
    expect(saveCustomTrialCode(storage, 'ff-t1_garbage')).toHaveLength(2);

    const afterRemove = removeCustomTrialCode(storage, after2[0].level.id);
    expect(afterRemove).toHaveLength(1);
    expect(loadSavedCustomTrials(storage)[0].level.siteId).toBe('slc-2');
  });
});

describe('Unified Mode Picker (mountModePicker)', () => {
  it('renders all 6 game modes with real localStorage star & platinum counts across 4 site packs', () => {
    const fixedNow = Date.UTC(2026, 5, 10, 12, 0, 0);
    const expectedWeekly = weeklyFeaturedTrialFor(fixedNow).label;
    const storage = memStorage({
      [TRIAL_PROGRESS_STORE_KEY]: JSON.stringify({
        'first-lift': { stars: 3, time: 9.0, medal: 'platinum' },
        'slc-1': { stars: 3, time: 18.0, medal: 'platinum' },
        'phx-2': { stars: 2, time: 28.0, medal: 'silver' },
        'abq-3': { stars: 3, time: 30.0, medal: 'gold' },
      }),
    });

    const stats = readTrialsModeStats(storage);
    expect(stats.earnedStars).toBe(11);
    expect(stats.totalStars).toBe(108);
    expect(stats.platinumCount).toBe(2);

    withMiniDom(() => {
      const container = new MiniEl('div');
      const selected: GameModeId[] = [];
      const handle = mountModePicker(container as unknown as HTMLElement, {
        activeMode: 'blitz',
        storage,
        nowMs: fixedNow,
        onSelectMode: (m) => selected.push(m),
      });

      const cards = container.queryAll((n) => n.getAttribute('data-mode') !== null);
      expect(cards.map((c) => c.getAttribute('data-mode'))).toEqual(GAME_MODE_CATALOG.map((m) => m.id));
      expect(cards).toHaveLength(6);

      // Active mode state
      const blitzCard = cards.find((c) => c.getAttribute('data-mode') === 'blitz')!;
      expect(blitzCard.className).toContain('is-active');
      expect(blitzCard.getAttribute('aria-pressed')).toBe('true');

      // Floor Trials anchor card carries real stars, platinum count, 4-site breakdown, and weekly trial
      const trialsCard = cards.find((c) => c.getAttribute('data-mode') === 'trials')!;
      expect(trialsCard.tagName).toBe('A');
      expect(trialsCard.getAttribute('href')).toBe('/trials.html');
      expect(trialsCard.queryAll((n) => n.getAttribute('data-role') === 'trials-stars')[0]?.textContent).toBe('11 / 108 ★');
      expect(trialsCard.queryAll((n) => n.getAttribute('data-role') === 'trials-platinum')[0]?.textContent).toBe('2 ◆ Platinum');
      expect(trialsCard.queryAll((n) => n.getAttribute('data-role') === 'trials-packs')[0]?.textContent).toBe(
        'DEN 3/54 · SLC 3/18 · PHX 2/18 · ABQ 3/18',
      );
      expect(trialsCard.queryAll((n) => n.getAttribute('data-role') === 'trials-weekly')[0]?.textContent).toBe(
        `Weekly · ${expectedWeekly}`,
      );

      // Clicking every mode fires onSelectMode with its exact id
      for (const card of cards) card.click();
      expect(selected).toEqual(['blitz', 'daily', 'coop', 'heat', 'trials', 'commander']);

      // Updating activeMode & variant re-renders cleanly
      handle.update({ activeMode: 'commander', variant: 'compact' });
      const root = container.queryAll((n) => n.getAttribute('role') === 'group')[0];
      expect(root?.getAttribute('data-variant')).toBe('compact');
      const cmdCard = container.queryAll((n) => n.getAttribute('data-mode') === 'commander')[0];
      expect(cmdCard?.className).toContain('is-active');

      // Updating storage reflects newly earned platinum on update()
      storage.setItem(
        TRIAL_PROGRESS_STORE_KEY,
        JSON.stringify({
          'first-lift': { stars: 3, time: 9.0, medal: 'platinum' },
          'slc-1': { stars: 3, time: 18.0, medal: 'platinum' },
          'phx-2': { stars: 3, time: 20.0, medal: 'platinum' },
          'abq-3': { stars: 3, time: 30.0, medal: 'gold' },
        }),
      );
      handle.update();
      expect(container.queryAll((n) => n.getAttribute('data-role') === 'trials-platinum')[0]?.textContent).toBe(
        '3 ◆ Platinum',
      );

      // Destroy empties container
      handle.destroy();
      expect(container.children).toHaveLength(0);
    });
  });

  it('omits platinum badge when zero platinum medals are earned and survives corrupt storage', () => {
    const storage = memStorage({ [TRIAL_PROGRESS_STORE_KEY]: '{not valid json' });
    withMiniDom(() => {
      const container = new MiniEl('div');
      const onSelect = vi.fn();
      mountModePicker(container as unknown as HTMLElement, { storage, onSelectMode: onSelect });
      expect(container.queryAll((n) => n.getAttribute('data-role') === 'trials-stars')[0]?.textContent).toBe('0 / 108 ★');
      expect(container.queryAll((n) => n.getAttribute('data-role') === 'trials-platinum')).toHaveLength(0);
    });
  });
});
