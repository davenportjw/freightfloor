/**
 * Wave 3 Lane 3A unit tests:
 * 1. Video-Game Title Screen (`mountHelp` hero stage, Toy Controls Row, Controls & Rules drawer, 6-mode arcade strip)
 * 2. Uncluttered Arcade HUD (`hudStyle` persistence, `V` cycle, collapsed bottom-left `#fare` chip, popping combo badge, inline Co-Op capsule pill, Settings controls)
 * 3. Arcade Directional Steering in Fixed-Floor Iso (`arcadeIsoMoveAngle`, `ClientStore.isArcadeIsoSteerActive`, `InputController` camera-switch release)
 * 4. Chase-Cam Forklift Rear Personality (cooling louvers, callsign plate, tail/brake light bars, Speedster dual exhausts)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoopWaveState, InputMessage } from '@warehouse/protocol';
import { createWorld, type FareOffer, type Vehicle } from '@warehouse/sim';
import {
  arcadeIsoMoveAngle,
  InputController,
  screenVectorToWorldAngle,
} from '../../src/input.js';
import { vehicleParts } from '../../src/render/vehicles.js';
import { createSessionActions } from '../../src/sessionActions.js';
import {
  ARCADE_ISO_STEER_KEY,
  ClientStore,
  HUD_MINIMAL_KEY,
  HUD_STYLE_KEY,
  readArcadeIsoSteerPref,
  readHudStyle,
} from '../../src/state.js';
import { compactFareChipText } from '../../src/ui/fareChoice.js';
import { introLiveShardText, introPlayLabel, introStartLabel, mountHelp } from '../../src/ui/help.js';
import { mountFlyouts, mountMenu } from '../../src/ui/menu.js';
import { GAME_MODE_CATALOG } from '../../src/ui/modePicker.js';
import { mountObjective } from '../../src/ui/objective.js';
import { RackLiftController } from '../../src/ui/rackLiftMinigame.js';
import { formatCoopCapsulePill, mountRunCapsule, runCapsuleView } from '../../src/ui/runCapsule.js';

function createMemoryStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

class MiniText {
  constructor(public raw: string) {}
  get textContent(): string {
    return this.raw;
  }
  set textContent(v: string) {
    this.raw = String(v);
  }
}

class MiniEl {
  readonly tagName: string;
  className = '';
  title = '';
  hidden = false;
  disabled = false;
  value = '';
  checked = false;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  children: Array<MiniEl | MiniText> = [];
  readonly dataset: Record<string, string>;
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
  };
  readonly classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => boolean;
  };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const self = this;
    this.dataset = new Proxy({} as Record<string, string>, {
      set(_t, prop: string, val: string) {
        const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        self.attrs.set(`data-${kebab}`, String(val));
        return true;
      },
      get(_t, prop: string) {
        const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        return self.attrs.get(`data-${kebab}`);
      },
    });
    this.classList = {
      contains: (cls: string) => self.className.split(/\s+/).filter(Boolean).includes(cls),
      add: (cls: string) => {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        set.add(cls);
        self.className = [...set].join(' ');
      },
      remove: (cls: string) => {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        set.delete(cls);
        self.className = [...set].join(' ');
      },
      toggle: (cls: string, force?: boolean) => {
        const has = self.classList.contains(cls);
        const next = force !== undefined ? force : !has;
        if (next) self.classList.add(cls);
        else self.classList.remove(cls);
        return next;
      },
    };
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
      fn({ target: this, preventDefault() {}, stopPropagation() {} });
    }
  }
  focus(): void {}
  querySelector(sel: string): MiniEl | null {
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      return this.queryAll((e) => e.classList.contains(cls))[0] ?? null;
    }
    const attrMatch = sel.match(/^\[([^=\]]+)="([^"]+)"\]$/);
    if (attrMatch) {
      return this.queryAll((e) => e.getAttribute(attrMatch[1]!) === attrMatch[2]!)[0] ?? null;
    }
    return null;
  }
  queryAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (node: MiniEl | MiniText) => {
      if (node instanceof MiniEl) {
        if (pred(node)) out.push(node);
        for (const ch of node.children) walk(ch);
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
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    createTextNode: (text: string) => new MiniText(text),
  };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Wave 3A Pillar 1: Video-Game Title Screen (#help & Mode Picker)', () => {
  it('renders hero title stage, Toy Controls Row (Ride / View / Sound), PLAY CTA, and tucked Controls & Rules drawer', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());

    expect(introPlayLabel(false)).toBe('▶ PLAY');
    expect(introPlayLabel(true)).toBe('Connecting…');
    expect(introStartLabel(false)).toBe('Start driving →');
    expect(introLiveShardText('den-1', 20, true)).toBe('DEN-1 · 20 rolling');
    expect(introLiveShardText('slc-2', 0, false)).toBe('Waking SLC-2…');

    // Every mode card has an icon and concise arcade blurb (<= 6 words)
    expect(GAME_MODE_CATALOG).toHaveLength(6);
    for (const mode of GAME_MODE_CATALOG) {
      expect(mode.icon.length).toBeGreaterThan(0);
      expect(mode.blurb.trim().split(/\s+/).length).toBeLessThanOrEqual(6);
    }

    withMiniDom(() => {
      const store = new ClientStore();
      store.welcomed = true;
      store.siteId = 'den-1';
      store.world = createWorld({ seed: 5, agents: 12 });
      store.ui.helpOpen = true;
      const overlay = new MiniEl('div');
      const soundSpy = vi.fn((on: boolean) => store.setSoundEnabled(on));
      const ctx = {
        store,
        actions: {
          showHelp: (open: boolean) => {
            store.ui.helpOpen = open;
          },
          quickDrive: vi.fn(),
          setSoundEnabled: soundSpy,
          setCameraViewMode: (m: 'iso' | 'chase' | 'cab') => store.setCameraViewMode(m),
          setChassis: (c: 'counterbalance' | 'reach' | 'speedster') => store.setChassis(c),
        },
      } as never;

      const help = mountHelp(overlay as unknown as HTMLElement, ctx, { getCallsign: () => 'Turbo-Fork' });
      help.update();

      // Hero tagline + live pulsing shard text + PLAY button
      expect(overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-hero-tagline')[0]?.textContent).toBe(
        'Stack pallets. Drift aisles. Out-ship the bots.',
      );
      expect(overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-live-shard')[0]?.textContent).toBe(
        `DEN-1 · ${store.world.vehicles.length} rolling`,
      );
      const playBtn = overlay.queryAll((e) => e.getAttribute('data-action') === 'close-intro')[0]!;
      expect(playBtn.textContent).toBe('▶ PLAY');

      // Launchpad visible by default; mechanical Controls & Rules panel tucked away until clicked
      const launchpad = overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-launchpad')[0]!;
      const rulesPanel = overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-rules-panel')[0]!;
      expect(launchpad.hidden).toBe(false);
      expect(rulesPanel.hidden).toBe(true);

      // Toy Controls Row: Pick Your Ride (3 vibe cards)
      const rideCards = overlay.queryAll((e) => e.getAttribute('data-chassis') !== null);
      expect(rideCards).toHaveLength(3);
      expect(rideCards.map((c) => c.textContent)).toEqual([
        expect.stringContaining('All-Rounder'),
        expect.stringContaining('Tight Drift'),
        expect.stringContaining('Turbo Sniper'),
      ]);
      rideCards[2]!.click();
      expect(store.chassis()).toBe('speedster');

      // Toy Controls Row: View Pill (Iso / Chase / Cab) + data-role hooks
      const viewPill = overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-drive-camera')[0]!;
      expect(viewPill).toBeDefined();
      const chaseBtn = viewPill.queryAll((e) => e.getAttribute('data-view-mode') === 'chase')[0]!;
      const cabBtn = viewPill.queryAll((e) => e.getAttribute('data-role') === 'intro-cab-view')[0]!;
      chaseBtn.click();
      expect(store.cameraViewMode()).toBe('chase');
      cabBtn.click();
      expect(store.cameraViewMode()).toBe('cab');
      expect(store.isCabViewPref()).toBe(true);

      // Toy Controls Row: Sound ON/OFF pill starts OFF and toggles ON on 1 click
      const soundBtn = overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-sound-toggle')[0]!;
      expect(store.isSoundEnabled()).toBe(false);
      expect(soundBtn.textContent).toBe('🔇 Sound OFF');
      soundBtn.click();
      expect(soundSpy).toHaveBeenCalledWith(true);
      expect(store.isSoundEnabled()).toBe(true);
      expect(soundBtn.textContent).toBe('🔊 Sound ON');

      // Clicking "Controls & Rules" reveals the tucked mechanical onboarding panel
      const controlsBtn = overlay.queryAll((e) => e.getAttribute('data-role') === 'intro-controls-toggle')[0]!;
      controlsBtn.click();
      expect(launchpad.hidden).toBe(true);
      expect(rulesPanel.hidden).toBe(false);
      controlsBtn.click();
      expect(launchpad.hidden).toBe(false);
      expect(rulesPanel.hidden).toBe(true);
    });
  });
});

describe('Wave 3A Pillar 2: Uncluttered Arcade HUD, Popping Combo, Docked #fare & V Cycle', () => {
  it('persists hudStyle (default arcade), cycles Arcade -> Minimal -> Dispatch -> Arcade on V, and exposes Settings toggles', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const store = new ClientStore();
    expect(store.hudStyle()).toBe('arcade');
    expect(store.ui.hudMinimal).toBe(false);

    // Cycle V #1: Arcade -> Minimal (preserves smoke test invariant: 1st V sets hud-minimal)
    store.cycleHudLayout();
    expect(store.ui.hudMinimal).toBe(true);
    expect(storage.getItem(HUD_MINIMAL_KEY)).toBe('1');

    // Cycle V #2: Minimal -> Dispatch
    store.cycleHudLayout();
    expect(store.ui.hudMinimal).toBe(false);
    expect(store.hudStyle()).toBe('dispatch');
    expect(storage.getItem(HUD_STYLE_KEY)).toBe('dispatch');

    // Cycle V #3: Dispatch -> Arcade
    store.cycleHudLayout();
    expect(store.ui.hudMinimal).toBe(false);
    expect(store.hudStyle()).toBe('arcade');
    expect(storage.getItem(HUD_STYLE_KEY)).toBe('arcade');

    // Safe fallback on corrupt/unavailable storage
    expect(readHudStyle(null)).toBe('arcade');
    expect(readHudStyle(createMemoryStorage({ [HUD_STYLE_KEY]: 'dispatch' }))).toBe('dispatch');
    expect(readHudStyle(createMemoryStorage({ [HUD_STYLE_KEY]: 'invalid' }))).toBe('arcade');

    withMiniDom(() => {
      const menuBtn = new MiniEl('button');
      const menuRoot = new MiniEl('nav');
      const flyoutRoot = new MiniEl('div');
      const ctx = {
        store,
        actions: {
          setOverlay: vi.fn(),
          setFlyout: (id: string | null) => {
            store.ui.flyout = id as never;
          },
          toggleMinimal: () => store.cycleHudLayout(),
          fit: vi.fn(),
          zoomBy: vi.fn(),
          setDispatchersCallPref: vi.fn(),
        },
      } as never;

      store.ui.overlay = 'menu';
      const menu = mountMenu(menuBtn as unknown as HTMLElement, menuRoot as unknown as HTMLElement, ctx);
      menu.update();
      expect(menuRoot.queryAll((e) => e.getAttribute('data-role') === 'hud-minimal-toggle')[0]?.textContent).toContain('Arcade');

      store.ui.overlay = null;
      store.ui.flyout = 'settings';
      const flyouts = mountFlyouts(flyoutRoot as unknown as HTMLElement, ctx);
      flyouts.update();

      const dispatchBtn = flyoutRoot.queryAll((e) => e.getAttribute('data-role') === 'settings-hud-dispatch')[0]!;
      dispatchBtn.click();
      expect(store.hudStyle()).toBe('dispatch');

      const arcadeIsoBtn = flyoutRoot.queryAll(
        (e) => e.getAttribute('data-role') === 'settings-arcade-iso-steer-toggle',
      )[0]!;
      expect(arcadeIsoBtn.textContent).toBe('Arcade Iso Steering: OFF');
      arcadeIsoBtn.click();
      expect(store.isArcadeIsoSteerEnabled()).toBe(true);
      flyouts.update();
      expect(arcadeIsoBtn.textContent).toBe('Arcade Iso Steering: ON');
    });
  });

  it('collapses #fare into a compact Q · Next Order chip in Arcade HUD, suppresses Co-Pilot/rival prose, and expands on Q / click', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());

    const offer: FareOffer = {
      since: 100,
      copilotId: 7,
      reason: 'closest P0 near aisle B with fastest turnaround',
      carpool: false,
      options: [
        { orderId: 7, farClass: 'short', carpool: false, p0: true, bay: 'E2', value: 42, tiles: 8, parEmpty: 4, parLoaded: 10 },
        { orderId: 12, farClass: 'long', carpool: false, p0: false, bay: 'W1', value: 80, tiles: 24, parEmpty: 8, parLoaded: 20 },
      ],
    };
    expect(compactFareChipText(offer, 0, 101)).toBe('Next Order · #7 → E2 · 42 pts · 4s');
    expect(compactFareChipText(null, 0, 101)).toBeNull();

    withMiniDom(() => {
      const store = new ClientStore();
      store.welcomed = true;
      store.world = createWorld({ seed: 3, agents: 2 });
      store.world.t = 101;
      const me = store.world.vehicles[0]!;
      const rival = store.world.vehicles[1]!;
      me.human = true;
      me.sPts = 90;
      me.rivalId = rival.id;
      me.fareOffer = offer;
      rival.sPts = 80;
      store.myVid = me.id;
      store.you = { clientId: 'c1', name: 'Ace', role: 'driver', vid: me.id };
      store.brainDecisions.set(rival.id, {
        vid: rival.id,
        note: 'Sprint straight to bay E2',
        latencyMs: 180,
      });

      const actions = createSessionActions({
        store,
        net: {
          join: vi.fn(),
          connect: vi.fn(),
          resumeIdentity: vi.fn(),
          claimQueueSeat: vi.fn(),
          leaveQueue: vi.fn(),
          autoClaimSeat: true,
        },
        input: { reset: vi.fn(), flush: vi.fn(), setBoost: vi.fn(), setTouchDirs: vi.fn(), releaseTouch: vi.fn() },
        rackLift: new RackLiftController(),
        send: vi.fn(() => true),
        notify: vi.fn(),
        setSwitching: vi.fn(),
        zoomBy: vi.fn(),
        fit: vi.fn(),
        follow: vi.fn(),
        panTo: vi.fn(),
        pollNetwork: vi.fn().mockResolvedValue(undefined),
        refreshDaily: vi.fn(),
        switchHelpTab: vi.fn(),
        markIntroDismissedAutoKeep: vi.fn(),
        maybeAutoKeep: vi.fn(),
        checkRunEnd: vi.fn(),
        updateUi: vi.fn(),
        safeStorage: () => null,
        adoptClientId: vi.fn(),
        getDisplayName: () => 'Ace',
        setDisplayName: vi.fn(),
        validateDisplayName: (n) => ({ ok: true, name: n }),
        setLastOrderAt: vi.fn(),
        setDepletedRunVid: vi.fn(),
        setRejoinFinishedVid: vi.fn(),
      });

      const objectiveEl = new MiniEl('div');
      const fareEl = new MiniEl('div');
      const alertEl = new MiniEl('div');
      const relocEl = new MiniEl('div');
      const mod = mountObjective(
        objectiveEl as unknown as HTMLElement,
        fareEl as unknown as HTMLElement,
        alertEl as unknown as HTMLElement,
        relocEl as unknown as HTMLElement,
        { store, actions },
        () => 'Steady',
      );

      // Arcade HUD default: collapsed to 1-pill Q chip + compact rival badge, zero prose!
      mod.update();
      expect(fareEl.dataset.hudStyle).toBe('arcade');
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'fare-toggle')).toHaveLength(1);
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'fare-option')).toHaveLength(0);
      expect(fareEl.queryAll((e) => e.classList.contains('fare-reason'))).toHaveLength(0);
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'rival-reason')).toHaveLength(0);
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'rival-pill')).toHaveLength(1);

      // Tapping Q (cycleFare) expands the order options cleanly and advances highlight
      actions.cycleFare();
      mod.update();
      expect(store.ui.fareExpanded).toBe(true);
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'fare-option')).toHaveLength(2);
      expect(fareEl.queryAll((e) => e.classList.contains('fare-reason'))).toHaveLength(0);

      // Switching to Dispatch mode restores full Co-Pilot reason + rival Gemini note
      store.setHudStyle('dispatch');
      mod.update();
      expect(fareEl.dataset.hudStyle).toBe('dispatch');
      expect(fareEl.queryAll((e) => e.classList.contains('fare-reason'))).toHaveLength(1);
      expect(fareEl.queryAll((e) => e.getAttribute('data-role') === 'rival-reason')).toHaveLength(1);
    });
  });

  it('activates popping combo badge when combo >= 1.2x and merges active Co-Op wave pill into #run in Arcade HUD', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    const wave: CoopWaveState = {
      active: true,
      wave: 3,
      quota: 18,
      delivered: 9,
      waveStartedAt: 100,
      waveEndsAt: 145,
      intermissionEndsAt: null,
      activeMutators: [],
      voteOptions: [],
      voteCounts: {},
      score: 420,
      bestWave: 3,
      failedAt: null,
    };
    const pill = formatCoopCapsulePill(wave, 115);
    expect(pill).toMatchObject({ wave: 3, delivered: 9, quota: 18, pct: 50, clock: '0:30', urgent: false });
    expect(formatCoopCapsulePill({ ...wave, intermissionEndsAt: 123 }, 115)).toBeNull();

    const vCold = runCapsuleView(
      { id: 'v1', runMode: 'coop', runPts: 50, combo: 1.0, runDeliveries: 1 } as unknown as Vehicle,
      { t: 115, coopWave: wave },
      [{ id: 'v1' }],
      1,
    );
    expect(vCold.comboHot).toBe(false);
    expect(vCold.coopPill?.text).toBe('W3 · 9/18 · 0:30');

    const vHot = runCapsuleView(
      { id: 'v1', runMode: 'coop', runPts: 120, combo: 1.5, runDeliveries: 2 } as unknown as Vehicle,
      { t: 115, coopWave: wave },
      [{ id: 'v1' }],
      1,
    );
    expect(vHot.comboHot).toBe(true);

    withMiniDom(() => {
      const store = new ClientStore();
      store.welcomed = true;
      store.world = createWorld({ seed: 2, agents: 1 });
      store.world.t = 115;
      const me = store.world.vehicles[0]!;
      me.human = true;
      me.runMode = 'coop';
      me.combo = 1.5;
      me.runDeliveries = 2;
      store.myVid = me.id;
      store.you = { clientId: 'c1', name: 'Ace', role: 'driver', vid: me.id };
      store.coopWave = wave;

      const root = new MiniEl('div');
      const cap = mountRunCapsule(root as unknown as HTMLElement, {
        store,
        actions: { setRunMode: vi.fn() },
      } as never);
      cap.update();
      expect(root.queryAll((e) => e.getAttribute('data-combo-hot') === 'true')).toHaveLength(1);
      expect(root.queryAll((e) => e.getAttribute('data-role') === 'coop-capsule-pill')).toHaveLength(1);

      // Dispatch mode leaves Co-Op HUD separate instead of merging into #run
      store.setHudStyle('dispatch');
      cap.update();
      expect(root.queryAll((e) => e.getAttribute('data-role') === 'coop-capsule-pill')).toHaveLength(0);
    });
  });
});

describe('Wave 3A Pillar 3: Arcade Directional Steering in Fixed-Floor Iso', () => {
  it('defaults arcadeIsoSteer OFF (classic steering), persists opt-in in localStorage, and activates ONLY in Fixed-Floor Iso', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const store = new ClientStore();
    store.welcomed = true;
    store.world = createWorld({ seed: 1, agents: 1 });
    const me = store.world.vehicles[0]!;
    me.human = true;
    store.myVid = me.id;
    store.you = { clientId: 'c1', name: 'Ace', role: 'driver', vid: me.id };

    expect(store.isArcadeIsoSteerEnabled()).toBe(false);
    expect(store.isArcadeIsoSteerActive()).toBe(false);
    expect(readArcadeIsoSteerPref(null)).toBe(false);

    // Opting IN persists across store instances and activates ONLY in Fixed-Floor Iso
    store.setArcadeIsoSteer(true);
    expect(store.isArcadeIsoSteerEnabled()).toBe(true);
    expect(store.isArcadeIsoSteerActive()).toBe(true);
    expect(storage.getItem(ARCADE_ISO_STEER_KEY)).toBe('1');
    expect(new ClientStore().isArcadeIsoSteerEnabled()).toBe(true);

    // Chase Cam, Cab View, and Forklift-Up ALWAYS force classic car steering
    store.setCameraViewMode('chase');
    expect(store.isArcadeIsoSteerActive()).toBe(false);
    store.setCameraViewMode('cab');
    expect(store.isArcadeIsoSteerActive()).toBe(false);
    store.setCameraViewMode('iso');
    expect(store.isArcadeIsoSteerActive()).toBe(true);
    store.setDriveCameraMode('headingUp');
    expect(store.isArcadeIsoSteerActive()).toBe(false);
    store.setDriveCameraMode('fixed');
    expect(store.isArcadeIsoSteerActive()).toBe(true);

    // Toggling preference back OFF persists across store instances
    store.setArcadeIsoSteer(false);
    expect(store.isArcadeIsoSteerActive()).toBe(false);
    expect(storage.getItem(ARCADE_ISO_STEER_KEY)).toBe('0');
    expect(new ClientStore().isArcadeIsoSteerEnabled()).toBe(false);
  });

  it('converts keyboard WASD/arrows via screenVectorToWorldAngle and drops moveAngle cleanly on release or camera switch', () => {
    expect(arcadeIsoMoveAngle({ up: true, down: false, left: false, right: false })).toBe(
      screenVectorToWorldAngle(0, -1, 0),
    );
    expect(arcadeIsoMoveAngle({ up: false, down: false, left: false, right: true })).toBe(
      screenVectorToWorldAngle(1, 0, 0),
    );
    expect(arcadeIsoMoveAngle({ up: true, down: false, left: false, right: true })).toBe(
      screenVectorToWorldAngle(1, -1, 0),
    );
    // Opposite keys cancel to neutral
    expect(arcadeIsoMoveAngle({ up: true, down: true, left: false, right: false })).toBeNull();
    expect(arcadeIsoMoveAngle({ up: false, down: false, left: true, right: true })).toBeNull();

    const sent: InputMessage[] = [];
    let arcadeOn = true;
    const ctrl = new InputController(
      (m) => sent.push(m),
      () => true,
      () => false,
      undefined,
      () => arcadeOn,
    );

    ctrl.keyDown({ code: 'KeyW' }, 10);
    expect(sent.at(-1)?.moveAngle).toBe(screenVectorToWorldAngle(0, -1, 0));

    // Adding D smoothly updates diagonal moveAngle
    ctrl.keyDown({ code: 'KeyD' }, 20);
    expect(sent.at(-1)?.moveAngle).toBe(screenVectorToWorldAngle(1, -1, 0));

    // Switching into Chase Cam mid-press drops moveAngle immediately via syncSteerMode
    arcadeOn = false;
    ctrl.syncSteerMode(30);
    expect(sent.at(-1)?.moveAngle).toBeNull();
    expect(sent.at(-1)?.up).toBe(true);
    expect(sent.at(-1)?.right).toBe(true);

    // Releasing keys while in Chase Cam keeps classic steering (no moveAngle emitted)
    ctrl.keyUp({ code: 'KeyD' }, 40);
    ctrl.keyUp({ code: 'KeyW' }, 50);
    expect(sent.at(-1)?.moveAngle).toBeUndefined();
  });
});

describe('Wave 3A Pillar 4: Chase-Cam Forklift Rear Personality', () => {
  const pose = { x: 10, y: 10, a: 0 };

  it('adds rear cooling louvers, callsign plate trim, and dual tail/brake light bars to counterbalance, reach, and speedster', () => {
    const w = createWorld({ seed: 9, agents: 1 });
    const base = w.vehicles[0]!;

    for (const chassis of ['counterbalance', 'reach', 'speedster'] as const) {
      const driving: Vehicle = { ...base, type: 'counterbalance', chassis, braking: false };
      const braking: Vehicle = { ...base, type: 'counterbalance', chassis, braking: true };

      const driveParts = vehicleParts(driving, pose, 0, 'den-1');
      const brakeParts = vehicleParts(braking, pose, 0, 'den-1');

      // Dual tail-light bars glow subtle ruby while driving and flare bright red when braking
      const driveTail = driveParts.filter((p) => p.role === 'brake');
      const brakeLights = brakeParts.filter((p) => p.role === 'brake');
      expect(driveTail).toHaveLength(2);
      expect(brakeLights).toHaveLength(2);
      expect(driveTail.every((p) => p.hex === '#991B1B')).toBe(true);
      expect(brakeLights.every((p) => p.hex === '#EF4444')).toBe(true);

      // Rear callsign plate (#E2E8F0) & cooling louvers sit cleanly on the rear counterweight face (cx < pose.x - 0.48)
      const rearTrims = driveParts.filter((p) => p.role === 'trim' && p.cx < pose.x - 0.48);
      expect(rearTrims.length).toBeGreaterThanOrEqual(7);
      expect(rearTrims.some((p) => p.hex === '#E2E8F0')).toBe(true);
    }

    // Speedster adds twin lower exhausts + aero diffuser accents on top of standard counterbalance rear detail
    const cbRear = vehicleParts({ ...base, type: 'counterbalance', chassis: 'counterbalance' }, pose, 0).filter(
      (p) => p.role === 'trim' && p.cx < pose.x - 0.48,
    );
    const spRear = vehicleParts({ ...base, type: 'counterbalance', chassis: 'speedster' }, pose, 0).filter(
      (p) => p.role === 'trim' && p.cx < pose.x - 0.48,
    );
    expect(spRear.length).toBeGreaterThan(cbRear.length);

    // AGV retains its clean autonomous rear (no always-on tail bars when not braking)
    const agvDriving = vehicleParts({ ...base, type: 'agv', braking: false }, pose, 0);
    expect(agvDriving.filter((p) => p.role === 'brake')).toHaveLength(0);
  });
});
