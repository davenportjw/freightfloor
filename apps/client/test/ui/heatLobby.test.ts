import { describe, expect, it, vi } from 'vitest';
import type { HeatRoomState } from '@warehouse/protocol';
import {
  buildHeatShareUrl,
  formatHeatClock,
  heatPodiumView,
  heatTickerRows,
  mountHeatLobbyModal,
  mountHeatTicker,
  nextPublicHeatCountdown,
  parseRoomCodeInput,
} from '../../src/ui/heatLobby.js';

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
  type = '';
  value = '';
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
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev });
    }
  }
  click(): void {
    this.dispatch('click');
  }
  focus(): void {}
  queryAll(pred: (n: MiniEl) => boolean): MiniEl[] {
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
  byRole(role: string): MiniEl | undefined {
    return this.queryAll((n) => n.getAttribute('data-role') === role)[0];
  }
}

function withFakeDom<T>(fn: () => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
    activeElement: null,
  };
  try {
    return fn();
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
  }
}

function sampleRoom(over: Partial<HeatRoomState> = {}): HeatRoomState {
  return {
    roomCode: 'K7M4P2',
    siteId: 'den-1',
    isPublic: false,
    phase: 'lobby',
    seed: 12345,
    startsAt: 0,
    endsAt: 0,
    hostPublicId: 'p1_host',
    maxPlayers: 8,
    players: [
      { publicId: 'p1_host', name: 'Ace', pts: 0, deliveries: 0, rank: 1 },
      { publicId: 'p1_guest', name: 'Bo', pts: 0, deliveries: 0, rank: 2 },
    ],
    ...over,
  };
}

describe('Blitz Heats pure viewmodels & helpers', () => {
  it('formats clocks, next UTC 4-min public heat countdown, share URLs, and room code inputs', () => {
    expect(formatHeatClock(185)).toBe('3:05');
    expect(formatHeatClock(0)).toBe('0:00');

    const cd = nextPublicHeatCountdown(Date.UTC(2026, 11, 7, 12, 2, 15));
    expect(cd.nextAtMs).toBe(Date.UTC(2026, 11, 7, 12, 4, 0));
    expect(cd.remainingSec).toBe(105);
    expect(cd.label).toBe('1:45');

    expect(buildHeatShareUrl('k7m4p2')).toBe('?room=K7M4P2');
    expect(buildHeatShareUrl('k7m4p2', 'https://freightfloor.app/?site=den-1')).toBe(
      'https://freightfloor.app/?site=den-1&room=K7M4P2',
    );

    expect(parseRoomCodeInput('  k7m4p2 ')).toBe('K7M4P2');
    expect(parseRoomCodeInput('ab')).toBeNull();
    expect(parseRoomCodeInput('   ')).toBeNull();
  });

  it('projects P1–P8 ticker rows and Podium top-3 + remaining finishers', () => {
    const players = Array.from({ length: 10 }, (_, idx) => ({
      publicId: `p1_${idx + 1}`,
      name: `Driver ${idx + 1}`,
      pts: 500 - idx * 40,
      deliveries: 10 - idx,
      rank: idx + 1,
      finished: true,
    }));
    const room = sampleRoom({ phase: 'podium', players });

    const ticker = heatTickerRows(room, 'p1_3');
    expect(ticker).toHaveLength(8);
    expect(ticker[0].posLabel).toBe('P1');
    expect(ticker[7].posLabel).toBe('P8');
    expect(ticker[2].isMe).toBe(true);
    expect(ticker[2].gapToLeader).toBe(-80);

    const podium = heatPodiumView(room, 'p1_5');
    expect(podium.top3.map((r) => r.posLabel)).toEqual(['P1', 'P2', 'P3']);
    expect(podium.rest).toHaveLength(7);
    expect(podium.winnerName).toBe('Driver 1');
    expect(podium.myRow?.posLabel).toBe('P5');
  });
});

describe('Blitz Heats modal & floating P1–P8 ticker UI', () => {
  it('supports entry actions, keeps Join-by-Code input stable across ticks, and validates bad codes', () => {
    withFakeDom(() => {
      const overlay = new MiniEl('div');
      const callbacks = {
        onCreatePrivateRoom: vi.fn(),
        onJoinByCode: vi.fn(),
        onJoinPublicHeat: vi.fn(),
        onStartHeat: vi.fn(),
        onLeaveRoom: vi.fn(),
        onClose: vi.fn(),
        onCopyLink: vi.fn(),
      };

      const modal = mountHeatLobbyModal(overlay as unknown as HTMLElement, callbacks);
      modal.update({
        open: true,
        room: null,
        myPublicId: 'p1_host',
        worldT: 10,
        nowMs: Date.UTC(2026, 11, 7, 12, 3, 20),
      });

      expect(overlay.hidden).toBe(false);
      expect(overlay.byRole('heat-public-countdown')?.textContent).toBe('0:40');

      const inputBefore = overlay.byRole('heat-code-input')!;
      inputBefore.value = 'k7m4p2';

      // Subsequent 10 Hz tick updates countdown WITHOUT replacing the input element
      modal.update({
        open: true,
        room: null,
        myPublicId: 'p1_host',
        worldT: 11,
        nowMs: Date.UTC(2026, 11, 7, 12, 3, 21),
      });
      expect(overlay.byRole('heat-code-input')).toBe(inputBefore);
      expect(overlay.byRole('heat-public-countdown')?.textContent).toBe('0:39');

      // Submitting valid code calls onJoinByCode with normalized uppercase code
      overlay.byRole('heat-join-code-btn')?.click();
      expect(callbacks.onJoinByCode).toHaveBeenCalledWith('K7M4P2');

      // Submitting invalid short code shows inline alert and does not invoke callback
      inputBefore.value = 'A';
      overlay.byRole('heat-join-code-btn')?.click();
      expect(callbacks.onJoinByCode).toHaveBeenCalledTimes(1);
      expect(overlay.byRole('heat-error')?.hidden).toBe(false);

      // Create Private Room & Join Public Heat actions
      overlay.byRole('heat-create-btn')?.click();
      expect(callbacks.onCreatePrivateRoom).toHaveBeenCalledTimes(1);
      overlay.byRole('heat-join-public-btn')?.click();
      expect(callbacks.onJoinPublicHeat).toHaveBeenCalledTimes(1);

      modal.destroy();
    });
  });

  it('renders host Start Heat + shareable ?room=XXXX copy link, non-host wait state, and Podium summary', () => {
    withFakeDom(() => {
      const overlay = new MiniEl('div');
      const callbacks = {
        onCreatePrivateRoom: vi.fn(),
        onJoinByCode: vi.fn(),
        onJoinPublicHeat: vi.fn(),
        onStartHeat: vi.fn(),
        onLeaveRoom: vi.fn(),
        onClose: vi.fn(),
        onCopyLink: vi.fn(),
      };
      const modal = mountHeatLobbyModal(overlay as unknown as HTMLElement, callbacks);

      // Host view in lobby
      modal.update({
        open: true,
        room: sampleRoom(),
        myPublicId: 'p1_host',
        worldT: 10,
        shareOrigin: 'https://freightfloor.app/',
      });
      expect(overlay.byRole('heat-room-code')?.textContent).toBe('K7M4P2');
      expect(overlay.byRole('heat-share-url')?.textContent).toBe('https://freightfloor.app/?room=K7M4P2');
      overlay.byRole('heat-copy-link')?.click();
      expect(callbacks.onCopyLink).toHaveBeenCalledWith('https://freightfloor.app/?room=K7M4P2');

      const startBtn = overlay.byRole('heat-start-btn');
      expect(startBtn).toBeDefined();
      startBtn!.click();
      expect(callbacks.onStartHeat).toHaveBeenCalledWith('K7M4P2');

      // Non-host view in lobby has NO Start Heat button
      modal.update({
        open: true,
        room: sampleRoom(),
        myPublicId: 'p1_guest',
        worldT: 10,
      });
      expect(overlay.byRole('heat-start-btn')).toBeUndefined();

      // Podium summary view
      modal.update({
        open: true,
        room: sampleRoom({
          phase: 'podium',
          players: [
            { publicId: 'p1_host', name: 'Ace', pts: 420, deliveries: 8, rank: 1, finished: true },
            { publicId: 'p1_guest', name: 'Bo', pts: 310, deliveries: 6, rank: 2, finished: true },
            { publicId: 'p1_third', name: 'Cy', pts: 250, deliveries: 5, rank: 3, finished: true },
            { publicId: 'p1_fourth', name: 'Di', pts: 190, deliveries: 4, rank: 4, finished: true },
          ],
        }),
        myPublicId: 'p1_guest',
        worldT: 200,
      });
      expect(overlay.byRole('heat-podium-mine')?.textContent).toContain('P2 of 4 · 310 pts');
      expect(overlay.queryAll((n) => n.getAttribute('data-rank') === '1')[0]?.textContent).toContain('Ace');

      modal.destroy();
    });
  });

  it('mounts floating P1–P8 position ticker for countdown, live, and podium phases', () => {
    withFakeDom(() => {
      const box = new MiniEl('div');
      const onOpenModal = vi.fn();
      const ticker = mountHeatTicker(box as unknown as HTMLElement, { onOpenModal });

      // Hidden when no room or in lobby
      ticker.update(null, 'p1_host', 0);
      expect(box.hidden).toBe(true);
      ticker.update(sampleRoom({ phase: 'lobby' }), 'p1_host', 0);
      expect(box.hidden).toBe(true);

      // Countdown phase
      ticker.update(sampleRoom({ phase: 'countdown', startsAt: 23 }), 'p1_host', 20);
      expect(box.hidden).toBe(false);
      expect(box.byRole('heat-ticker-countdown')?.textContent).toBe('3');

      // Live P1–P8 ticker
      const liveRoom = sampleRoom({
        phase: 'live',
        startsAt: 23,
        endsAt: 203,
        players: [
          { publicId: 'p1_guest', name: 'Bo', pts: 290, deliveries: 5, rank: 1 },
          { publicId: 'p1_host', name: 'Ace', pts: 240, deliveries: 4, rank: 2 },
        ],
      });
      ticker.update(liveRoom, 'p1_host', 103);
      expect(box.byRole('heat-ticker-clock')?.textContent).toBe('1:40');
      const rows = box.queryAll((n) => n.getAttribute('data-pos') !== null);
      expect(rows.map((r) => r.getAttribute('data-pos'))).toEqual(['P1', 'P2']);
      expect(rows[1].className).toContain('me');

      // Podium summary pill opens modal on click
      ticker.update({ ...liveRoom, phase: 'podium' }, 'p1_host', 205);
      const podEl = box.queryAll((n) => n.getAttribute('data-phase') === 'podium')[0];
      expect(podEl?.textContent).toContain('P1 Bo · 290 pts');
      podEl?.click();
      expect(onOpenModal).toHaveBeenCalledTimes(1);

      ticker.destroy();
    });
  });
});
