import { describe, expect, it, vi } from 'vitest';
import { decodeGhost, encodeGhost, type GhostTrack } from '@warehouse/sim';
import type { DailyGhostsResponse } from '@warehouse/protocol';
import {
  DAILY_GHOST_DT,
  DAILY_GHOST_HZ,
  DAILY_GHOST_MAX_CHARS,
  DailyGhostRecorder,
  decodeDailyGhostTrack,
  encodeDailyGhostCapped,
  sampleDailyGhost,
} from '../src/dailyGhostRecorder.js';
import {
  cycleDailyGhostMode,
  DailyGhostVisual,
  ghostPolyline,
} from '../src/render/ghost.js';
import {
  createDailyGhostPill,
  dailyGhostAvailability,
  loadDailyGhostMode,
  saveDailyGhostMode,
} from '../src/ui/daily.js';

function makeTrack(samples = 15, offsetX = 0): string {
  const tk: GhostTrack = { x: [], y: [], a: [], fork: [], sway: [], stack: [], events: [] };
  for (let i = 0; i < samples; i++) {
    tk.x.push(5 + offsetX + i * 0.4);
    tk.y.push(8 + Math.sin(i * 0.2) * 0.3);
    tk.a.push(0.1 * i);
    tk.fork.push(i > 5 ? 0.6 : 0.1);
    tk.sway.push(i > 5 ? 0.25 : 0);
    tk.stack.push(i > 5 ? 2 : 0);
  }
  return encodeGhost(tk);
}

describe('DailyGhostRecorder & sampleDailyGhost', () => {
  it('records at 5 Hz only during active daily runs and encodes cleanly under 24 KB', () => {
    expect(DAILY_GHOST_HZ).toBe(5);
    expect(DAILY_GHOST_DT).toBeCloseTo(0.2, 6);

    const rec = new DailyGhostRecorder();

    // Non-daily mode is ignored
    expect(
      rec.sample(
        {
          px: 5,
          py: 5,
          angle: 0,
          runMode: 'blitz',
          runStartedAt: 10,
          dailyKey: '2026-12-07',
        },
        10.0,
      ),
    ).toBe(false);
    expect(rec.sampleCount).toBe(0);

    // Feed 10 Hz updates (0.1 s step) for 180 seconds -> should produce 901 samples at 5 Hz
    for (let tick = 0; tick <= 1800; tick++) {
      const worldT = 100 + tick * 0.1;
      const elapsed = tick * 0.1;
      const recorded = rec.sample(
        {
          px: 6 + (elapsed % 30) * 0.6,
          py: 10 + Math.sin(elapsed * 0.25) * 1.5,
          angle: (elapsed * 0.15) % (2 * Math.PI),
          fork: tick % 40 > 20 ? 0.75 : 0.1,
          cargoCount: tick % 60 > 30 ? 2 : 0,
          sway: Math.sin(elapsed) * 0.4,
          runMode: 'daily',
          runStartedAt: 100,
          runFinished: false,
          dailyKey: '2026-12-07',
        },
        worldT,
      );
      if (tick % 2 === 0) expect(recorded).toBe(true);
      else expect(recorded).toBe(false);
    }

    const res = rec.finish();
    expect(res).not.toBeNull();
    expect(res!.dayKey).toBe('2026-12-07');
    expect(res!.sampleCount).toBe(901);
    expect(res!.track.length).toBeGreaterThan(20);
    expect(res!.track.length).toBeLessThanOrEqual(DAILY_GHOST_MAX_CHARS);

    // Double finish returns null (prevents duplicate submissions)
    expect(rec.finish()).toBeNull();

    // Decoded track matches sim decodeGhost & captures pick/drop events
    const decoded = decodeGhost(res!.track);
    expect(decoded.x.length).toBe(901);
    expect(decoded.events.some((e) => e.kind === 'pick')).toBe(true);
    expect(decoded.events.some((e) => e.kind === 'drop')).toBe(true);
  });

  it('interpolates skipped 5 Hz buckets and samples pose, fork, cargo, sway & shortest-arc angle', () => {
    const rec = new DailyGhostRecorder();
    // Sample at t=0.0 (idx 0) with angle close to +PI, then skip idx 1 and sample at t=0.4 (idx 2) close to -PI
    rec.sample(
      {
        px: 10,
        py: 4,
        angle: Math.PI - 0.1,
        fork: 0.0,
        cargoCount: 1,
        sway: -0.2,
        runMode: 'daily',
        runStartedAt: 50,
        dailyKey: '2026-12-07',
      },
      50.0,
    );
    rec.sample(
      {
        px: 12,
        py: 6,
        angle: -Math.PI + 0.1,
        fork: 1.0,
        cargoCount: 2,
        sway: 0.6,
        runMode: 'daily',
        runStartedAt: 50,
        dailyKey: '2026-12-07',
      },
      50.4,
    );

    const out = rec.finish()!;
    expect(out.sampleCount).toBe(3);

    const mid = sampleDailyGhost(out.track, 0.2)!;
    expect(mid.x).toBeCloseTo(11, 1);
    expect(mid.y).toBeCloseTo(5, 1);
    // Shortest arc across +-PI passes through +-PI, NOT 0
    expect(Math.abs(mid.angle)).toBeGreaterThan(2.9);
    expect(mid.fork).toBeCloseTo(0.5, 1);
    expect(mid.sway).toBeCloseTo(0.2, 1);
    expect(mid.cargo).toBe(1);
    expect(mid.done).toBe(false);

    const end = sampleDailyGhost(out.track, 1.0)!;
    expect(end.done).toBe(true);
    expect(end.cargo).toBe(2);

    // Invalid track safely returns null
    expect(decodeDailyGhostTrack('broken***')).toBeNull();
    expect(sampleDailyGhost('broken***', 0.5)).toBeNull();
  });

  it('caps encoded track strictly under maxChars even on huge synthetic tracks', () => {
    const tk: GhostTrack = { x: [], y: [], a: [], fork: [], sway: [], stack: [], events: [] };
    for (let i = 0; i < 600; i++) {
      tk.x.push(5 + (i % 2) * 3);
      tk.y.push(5 + ((i * 7) % 13));
      tk.a.push((i * 1.1) % (2 * Math.PI));
      tk.fork.push((i % 5) / 4);
      tk.sway.push(((i % 7) - 3) * 0.2);
      tk.stack.push(i % 4);
    }
    const capped = encodeDailyGhostCapped(tk, 400);
    expect(capped.length).toBeLessThanOrEqual(400);
    expect(decodeGhost(capped).x.length).toBeGreaterThan(10);
  });
});

describe('DailyGhostVisual (render/ghost.ts) & Daily Ghost Pill (ui/daily.ts)', () => {
  it('stays backwards-compatible with Floor Trials ghostPolyline and cycles #1 / My Best / Off', () => {
    expect(ghostPolyline({ x: 1, y: 1 }, [{ x: 2, y: 1 }])).toEqual([
      { x: 1, y: 1 },
      { x: 2.5, y: 1.5 },
    ]);

    expect(cycleDailyGhostMode('leader')).toBe('mine');
    expect(cycleDailyGhostMode('mine')).toBe('off');
    expect(cycleDailyGhostMode('off')).toBe('leader');

    const vis = new DailyGhostVisual();
    expect(vis.getMode()).toBe('leader');
    expect(vis.sample(1.0)).toEqual([]); // no fabricated ghosts

    const leaderTrack = makeTrack(20, 0);
    const mineTrack = makeTrack(20, 3);
    const payload: DailyGhostsResponse = {
      dayKey: '2026-12-07',
      leader: { publicId: 'p1_lead', name: 'Ace', score: 450, deliveries: 9, track: leaderTrack },
      myBest: { publicId: 'p1_me', name: 'Me', score: 320, deliveries: 6, track: mineTrack },
    };
    vis.setData(payload);
    expect(vis.hasLeader()).toBe(true);
    expect(vis.hasMyBest()).toBe(true);

    // '#1' mode returns leader (primary) + distinct myBest (secondary)
    const inLeaderMode = vis.sample(1.0);
    expect(inLeaderMode).toHaveLength(2);
    expect(inLeaderMode[0].slot).toBe('leader');
    expect(inLeaderMode[0].primary).toBe(true);
    expect(inLeaderMode[0].label).toBe('#1 Ace · 450 pts');
    expect(inLeaderMode[1].slot).toBe('mine');
    expect(inLeaderMode[1].primary).toBe(false);

    // Identical tracks collapse to one ghost labelled "#1 You"
    vis.setData({ ...payload, myBest: { ...payload.leader! } });
    const deduped = vis.sample(1.0);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].label).toBe('#1 You · 450 pts');

    // Restore distinct tracks and cycle with G -> 'mine' -> 'off' -> 'leader'
    vis.setData(payload);
    expect(vis.cycleMode()).toBe('mine');
    const mineOnly = vis.sample(1.0);
    expect(mineOnly).toHaveLength(1);
    expect(mineOnly[0].slot).toBe('mine');
    expect(mineOnly[0].primary).toBe(true);

    expect(vis.cycleMode()).toBe('off');
    expect(vis.sample(1.0)).toEqual([]);

    expect(vis.cycleMode()).toBe('leader');

    // drawOnOverlay renders safely onto a minimal 2D context stand-in
    const ops: string[] = [];
    const fakeCtx = {
      save: () => ops.push('save'),
      restore: () => ops.push('restore'),
      beginPath: () => ops.push('beginPath'),
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => ops.push('stroke'),
      fill: () => ops.push('fill'),
      roundRect: () => {},
      setLineDash: () => {},
      measureText: (t: string) => ({ width: t.length * 7 }),
      fillText: (t: string) => ops.push(`text:${t}`),
      globalAlpha: 1,
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;

    vis.drawOnOverlay(fakeCtx, (x, y) => [x * 10, y * 10], 1.0, { viewport: { w: 800, h: 600 } });
    expect(ops).toContain('text:#1 Ace · 450 pts');
    expect(ops).toContain('text:My Best · 320 pts');
  });

  it('persists Daily ghost mode and renders real availability pill without fabricating ghosts', () => {
    const storeMap = new Map<string, string>();
    const storage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => void storeMap.set(k, v),
    };
    expect(loadDailyGhostMode(storage)).toBe('leader');
    saveDailyGhostMode(storage, 'mine');
    expect(loadDailyGhostMode(storage)).toBe('mine');

    const none = dailyGhostAvailability(null, '2026-12-07', 'leader');
    expect(none.hasLeader).toBe(false);
    expect(none.activeAvailable).toBe(false);
    expect(none.leaderText).toBe('No leader ghost yet');

    const withLeader: DailyGhostsResponse = {
      dayKey: '2026-12-07',
      leader: { publicId: 'p1_a', name: 'Ace', score: 420, deliveries: 8, track: makeTrack(6) },
      myBest: null,
    };
    const avail = dailyGhostAvailability(withLeader, '2026-12-07', 'leader');
    expect(avail.hasLeader).toBe(true);
    expect(avail.hasMyBest).toBe(false);
    expect(avail.leaderText).toBe('#1 Ace · 420 pts');
    expect(avail.activeAvailable).toBe(true);

    // Minimal DOM stand-in for createDailyGhostPill
    class MiniNode {
      tagName: string;
      className = '';
      title = '';
      type = '';
      attrs = new Map<string, string>();
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      children: Array<MiniNode | { textContent: string }> = [];
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get textContent(): string {
        return this.children.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        this.children = v ? [{ textContent: String(v) }] : [];
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v));
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      append(...nodes: Array<MiniNode | { textContent: string }>): void {
        this.children.push(...nodes);
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      click(): void {
        for (const fn of this.listeners.get('click') ?? []) {
          fn({ preventDefault() {}, stopPropagation() {} });
        }
      }
      findAll(pred: (n: MiniNode) => boolean): MiniNode[] {
        const out: MiniNode[] = [];
        const walk = (n: MiniNode | { textContent: string }) => {
          if (n instanceof MiniNode) {
            if (pred(n)) out.push(n);
            for (const c of n.children) walk(c);
          }
        };
        walk(this);
        return out;
      }
    }

    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new MiniNode(tag),
      createTextNode: (t: string) => ({ textContent: t }),
    };

    try {
      const onSelect = vi.fn();
      const pill = createDailyGhostPill({ onSelectMode: onSelect });
      const root = pill.el as unknown as MiniNode;

      pill.update('leader', null, '2026-12-07');
      expect(root.getAttribute('data-leader-available')).toBe('false');
      const statusNode = root.findAll((n) => n.getAttribute('data-role') === 'daily-ghost-status')[0];
      expect(statusNode.textContent).toBe('No leader ghost yet');

      const btnsBefore = root.findAll((n) => n.tagName === 'BUTTON');
      expect(btnsBefore.map((b) => b.textContent)).toEqual(['#1', 'My Best', 'Off']);

      // Updating with real leader data keeps exact same button DOM nodes (click-safe at 10 Hz)
      pill.update('leader', withLeader, '2026-12-07');
      const btnsAfter = root.findAll((n) => n.tagName === 'BUTTON');
      expect(btnsAfter[0]).toBe(btnsBefore[0]);
      expect(root.getAttribute('data-leader-available')).toBe('true');
      expect(statusNode.textContent).toBe('#1 Ace · 420 pts');

      // Clicking "My Best" invokes callback
      btnsAfter[1].click();
      expect(onSelect).toHaveBeenCalledWith('mine');
    } finally {
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });
});
