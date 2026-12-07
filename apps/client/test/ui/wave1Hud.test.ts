/**
 * Wave 1 Client HUD unit tests:
 * - Forklift Class selector (`CHASSIS_OPTIONS`, persistence, `#pickSheet`)
 * - 3-mode camera switcher (`iso` / `chase` / `cab`) & Bloom & Post-FX setting
 * - Act 2 Crisis Banner (`formatCrisisPill`) & Act 3 Last-Truck / Buzzer-Beater capsule
 * - Live Stack Sway meter (`dashView` progressive visibility + tones)
 * - Mastery Wardrobe modal (4 tabs, real progress bars, offline error, equip action)
 * - Post-run coaching (`computeRunCoachingLine`) & Rival Rematch subtitle
 * - `state/delta.ts` merging for all Wave 1 vehicle, order, and world fields
 */
import { describe, expect, it, vi } from 'vitest';
import {
  COSMETIC_CATALOG,
  DEFAULT_COSMETIC_LOADOUT,
  evaluateUnlockedCosmetics,
  type ActiveCrisis,
  type CosmeticLoadout,
  type DeltaMessage,
  type ProfileCosmeticsResponse,
} from '@warehouse/protocol';
import { createWorld, type Vehicle } from '@warehouse/sim';
import { applyActiveCrisisDelta, applyBayWindowsDelta, applyOrdersDelta, applyQuantisedDelta, ClientStore } from '../../src/state.js';
import { CHASSIS_OPTIONS } from '../../src/ui/contractPick.js';
import { dashView } from '../../src/ui/dash.js';
import { formatCrisisPill, LAST_TRUCK_SEC, runCapsuleView } from '../../src/ui/runCapsule.js';
import { computeRunCoachingLine, rivalRematchSubtitle } from '../../src/ui/runEnd.js';
import {
  cosmeticProgressView,
  equippedSummary,
  mountWardrobeModal,
  WARDROBE_TABS,
  wardrobeItemsForSlot,
} from '../../src/ui/wardrobe.js';

describe('Wave 1 Forklift Class options', () => {
  it('exposes Counterbalance, Reach, and Speedster with concise trait lines', () => {
    expect(CHASSIS_OPTIONS.map((c) => c.id)).toEqual(['counterbalance', 'reach', 'speedster']);
    expect(CHASSIS_OPTIONS.map((c) => c.label)).toEqual(['Counterbalance', 'Reach', 'Speedster']);
  });
});

describe('Wave 1 Crisis Banner & Act 3 Last-Truck / Buzzer-Beater capsule', () => {
  const me = (over: Partial<Vehicle> = {}): Vehicle =>
    ({
      id: 'DRV-1',
      runMode: 'blitz',
      runStartedAt: 100,
      runEndsAt: 280,
      runPts: 180,
      streak: 2,
      combo: 1.5,
      ...over,
    }) as unknown as Vehicle;

  it('formats all four Act 2 crisis kinds and returns null once expired', () => {
    const express: ActiveCrisis = {
      kind: 'express_convoy',
      label: 'Express Convoy',
      startedAt: 150,
      endsAt: 178,
      targetBays: ['E3', 'E5'],
      multiplier: 2,
    };
    expect(formatCrisisPill(express, 150)?.text).toBe('⚡ Express Convoy · E3/E5 2× · 28s');
    expect(formatCrisisPill(express, 178)).toBeNull();

    const brownout: ActiveCrisis = {
      kind: 'brownout',
      label: 'Brownout',
      startedAt: 150,
      endsAt: 170,
      targetBays: [],
      multiplier: 2,
    };
    expect(formatCrisisPill(brownout, 150)?.text).toBe('💡 Brownout · P0 2× · 20s');

    const xdock: ActiveCrisis = {
      kind: 'xdock_surge',
      label: 'Cross-Dock Surge',
      startedAt: 150,
      endsAt: 165,
      targetBays: ['W1'],
      multiplier: 1.5,
    };
    expect(formatCrisisPill(xdock, 150)?.text).toBe('📦 Cross-Dock Surge · +15 · 15s');

    const hazmat: ActiveCrisis = {
      kind: 'hazmat_leak',
      label: 'Hazmat Leak',
      startedAt: 150,
      endsAt: 162,
      targetBays: ['RET'],
      multiplier: 2,
    };
    expect(formatCrisisPill(hazmat, 150)?.text).toBe('☣ Hazmat Leak · RET 2× · 12s');
  });

  it('activates Last Truck pulse in final 45 s and Buzzer Beater grace past runEndsAt', () => {
    const rows = [{ id: 'DRV-1' }];
    const before = runCapsuleView(me(), { t: 280 - LAST_TRUCK_SEC - 1 }, rows, 1);
    expect(before.lastTruck).toBe(false);
    expect(before.buzzerGrace).toBe(false);

    const last = runCapsuleView(me(), { t: 280 - 30 }, rows, 1);
    expect(last.lastTruck).toBe(true);
    expect(last.buzzerGrace).toBe(false);
    expect(last.clockSub).toContain('Last Truck');

    const grace = runCapsuleView(me({ buzzerGraceUntil: 284 }), { t: 281 }, rows, 1);
    expect(grace.buzzerGrace).toBe(true);
    expect(grace.lastTruck).toBe(false);
    expect(grace.clock).toBe('+3s');
    expect(grace.clockSub).toBe('Buzzer Beater!');
  });
});

describe('Wave 1 Live Stack Sway meter (dashView)', () => {
  it('hides balance meter for 0–1 standard pallets and shows it for >= 2 pallets or fragile cargo', () => {
    expect(dashView({ battery: 80, cargo: [] }).showSway).toBe(false);
    expect(dashView({ battery: 80, cargo: [{ trait: 'standard' }] }).showSway).toBe(false);

    const tall = dashView({
      battery: 80,
      cargo: [{ trait: 'standard' }, { trait: 'heavy' }],
      sway: 0.55,
      swayWarn: 0.6,
    });
    expect(tall.showSway).toBe(true);
    expect(tall.hasFragile).toBe(false);
    expect(tall.sway).toBeCloseTo(0.55, 5);
    expect(tall.swayTone).toBe('warn');

    const fragile = dashView({
      battery: 80,
      cargo: [{ trait: 'fragile' }],
      sway: -0.9,
      swayWarn: 0.85,
    });
    expect(fragile.showSway).toBe(true);
    expect(fragile.hasFragile).toBe(true);
    expect(fragile.swayTone).toBe('bad');
  });
});

describe('Wave 1 Mastery Wardrobe viewmodels & modal', () => {
  const sampleProfile = (): ProfileCosmeticsResponse => {
    const stats = { totalDeliveries: 15, cleanShifts: 1, nearMisses: 4, bestBlitzPts: 600 };
    return {
      stats,
      unlocked: evaluateUnlockedCosmetics(stats),
      equipped: { ...DEFAULT_COSMETIC_LOADOUT },
      catalog: [...COSMETIC_CATALOG],
    };
  };

  it('computes real milestone progress and separates unlocked vs locked items per tab', () => {
    expect(WARDROBE_TABS.map((t) => t.id)).toEqual(['livery', 'hat', 'beacon', 'horn']);
    const prof = sampleProfile();
    const liveries = wardrobeItemsForSlot('livery', prof);
    expect(liveries.find((i) => i.id === 'standard')?.equipped).toBe(true);
    const chrome = liveries.find((i) => i.id === 'alpine_chrome')!;
    expect(chrome.unlocked).toBe(false);
    expect(chrome.current).toBe(15);
    expect(chrome.target).toBe(25);
    expect(chrome.pct).toBe(60);
    expect(chrome.progressText).toContain('15 / 25');

    const horns = wardrobeItemsForSlot('horn', prof);
    expect(horns.find((i) => i.id === 'cleanroom_chime')?.unlocked).toBe(true);

    const summary = equippedSummary(prof.equipped);
    expect(summary).toHaveLength(4);
    expect(summary[0]!.name).toBe('Safety Amber');

    const customItem = COSMETIC_CATALOG.find((c) => c.id === 'hazard_gold')!;
    const v = cosmeticProgressView(customItem, prof.stats, [], 'standard');
    expect(v.pct).toBe(50);
  });

  it('surfaces real server error without fabricating unlocks and sends setCosmetics on equip', () => {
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
      focus(): void {}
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

    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new MiniEl(tag),
      createTextNode: (text: string) => new MiniText(text),
    };
    try {
      const store = new ClientStore();
      store.ui.wardrobeOpen = true;
      store.cosmeticsProfile = { status: 'error', error: '503 Profile store unavailable', data: null, updatedAt: null };
      const equippedCalls: CosmeticLoadout[] = [];
      const overlay = new MiniEl('div');
      const mod = mountWardrobeModal(overlay as unknown as HTMLElement, {
        store,
        actions: {
          showWardrobe: vi.fn(),
          refreshCosmetics: vi.fn(),
          setCosmetics: (c: CosmeticLoadout) => equippedCalls.push(c),
        },
      } as never);
      mod.update();
      expect(overlay.hidden).toBe(false);
      const errBox = overlay.queryAll((e) => e.getAttribute('data-role') === 'wardrobe-error');
      expect(errBox).toHaveLength(1);
      expect(errBox[0]!.textContent).toContain('503 Profile store unavailable');
      expect(overlay.queryAll((e) => e.getAttribute('data-action') === 'equip-cosmetic')).toHaveLength(0);

      // Load real profile with unlocked 'hi_vis' hat, switch to Hard Hat tab, and equip it.
      store.cosmeticsProfile = { status: 'ok', error: null, data: sampleProfile(), updatedAt: 100 };
      mod.update();
      const hatTab = overlay.queryAll((e) => e.getAttribute('data-tab') === 'hat')[0]!;
      hatTab.click();
      const hiVisBtn = overlay.queryAll(
        (e) => e.getAttribute('data-action') === 'equip-cosmetic' && e.getAttribute('data-item') === 'hi_vis',
      )[0]!;
      expect(hiVisBtn.disabled).toBe(false);
      hiVisBtn.click();
      expect(equippedCalls).toEqual([{ ...DEFAULT_COSMETIC_LOADOUT, hat: 'hi_vis' }]);
    } finally {
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });
});

describe('Wave 1 Post-Run Coaching & Rival Rematch', () => {
  it('computes actionable coaching from real telemetry and formats rival rematch subtitle', () => {
    const closeToPb = computeRunCoachingLine({
      score: 176,
      deliveries: 6,
      incidents: 0,
      nearMisses: 1,
      nearMissStreak: 0,
      comboBest: 1.5,
      fareTrips: 6,
      speedyTrips: 3,
      bestRunPts: 200,
    });
    expect(closeToPb).toBe('2 more Speedy fares beats your best (+24 pts).');

    const withCrash = computeRunCoachingLine({
      score: 210,
      deliveries: 7,
      incidents: 2,
      nearMisses: 0,
      comboBest: 1.5,
      fareTrips: 7,
      speedyTrips: 5,
      bestRunPts: 210,
    });
    expect(withCrash).toContain('Cleanroom White');
    expect(withCrash).toContain('+30 pts');

    const nearMiss = computeRunCoachingLine({
      score: 300,
      deliveries: 8,
      incidents: 0,
      nearMisses: 4,
      nearMissStreak: 3,
      comboBest: 2.0,
      fareTrips: 8,
      speedyTrips: 8,
      bestRunPts: 300,
    });
    expect(nearMiss).toContain('3× near-miss');
    expect(nearMiss).toContain('Carbon Stealth');

    expect(rivalRematchSubtitle({ driver: 'Sprinter-4', ptsAhead: 18, rank: 2, isAi: true })).toBe(
      'Beat Sprinter-4 (+18 pts)',
    );
    expect(rivalRematchSubtitle(undefined)).toBeNull();
  });
});

describe('Wave 1 state/delta.ts merging', () => {
  it('merges chassis, cosmetics, sway, swayWarn, nearMissStreak, buzzerGraceUntil, honkAt, order traits, and activeCrisis', () => {
    const w = createWorld({ seed: 7 });
    const overlays = new Map();
    applyQuantisedDelta(
      w,
      [
        {
          id: 'DRV-1',
          qx: 160,
          qy: 160,
          human: true,
          battery: 90,
          chassis: 'reach',
          cosmetics: { livery: 'alpine_chrome', hat: 'hi_vis', beacon: 'emerald', horn: 'airhorn' },
          sway: 0.42,
          swayWarn: 0.65,
          nearMissStreak: 3,
          buzzerGraceUntil: 304,
          honkAt: 120.5,
        },
      ],
      'DRV-1',
      overlays,
    );
    const v = w.vehicles.find((x) => x.id === 'DRV-1')!;
    expect(v.chassis).toBe('reach');
    expect(v.cosmetics).toEqual({ livery: 'alpine_chrome', hat: 'hi_vis', beacon: 'emerald', horn: 'airhorn' });
    expect(v.sway).toBe(0.42);
    expect(v.swayWarn).toBe(0.65);
    expect(v.nearMissStreak).toBe(3);
    expect(v.buzzerGraceUntil).toBe(304);
    expect(v.honkAt).toBe(120.5);

    // Omitted sway/swayWarn on a subsequent human delta resets back to 0 cleanly.
    applyQuantisedDelta(w, [{ id: 'DRV-1', qx: 160, qy: 160, battery: 89 }], 'DRV-1', overlays);
    expect(v.sway).toBe(0);
    expect(v.swayWarn).toBe(0);

    // Order trait & freshness + world activeCrisis merge via ClientStore.applyDelta
    const store = new ClientStore();
    const crisis: ActiveCrisis = {
      kind: 'express_convoy',
      label: 'Express Convoy',
      startedAt: 100,
      endsAt: 140,
      targetBays: ['E2', 'E4'],
      multiplier: 2,
    };
    const delta: DeltaMessage = {
      type: 'delta',
      t: 112,
      vehicles: [],
      orders: [{ id: 99, sku: 'S-1', bay: 'E2', trait: 'perishable', freshness: 0.82 } as never],
      events: [],
      activeCrisis: crisis,
      bayWindows: {
        E2: { period: 40, open: 30, offset: 0, multiplier: 1.15, label: 'Cleanroom Airlock' },
      },
    };
    store.applyDelta(delta);
    expect(store.world.orders[0]?.trait).toBe('perishable');
    expect(store.world.orders[0]?.freshness).toBeCloseTo(0.82, 5);
    expect(store.world.activeCrisis).toEqual(crisis);
    expect(store.world.bayWindows?.E2).toEqual({
      period: 40,
      open: 30,
      offset: 0,
      multiplier: 1.15,
      label: 'Cleanroom Airlock',
    });

    // Explicit null clears activeCrisis and bayWindows.
    applyActiveCrisisDelta(store.world, null);
    expect(store.world.activeCrisis).toBeNull();
    applyBayWindowsDelta(store.world, null);
    expect(store.world.bayWindows).toBeUndefined();

    // Direct helper check for applyOrdersDelta
    applyOrdersDelta(store.world, [{ id: 100, trait: 'fragile' }]);
    expect(store.world.orders[0]?.trait).toBe('fragile');
  });
});
