import { describe, expect, it, vi } from 'vitest';
import {
  AgentDirectiveSchema,
  CommanderTruckSpecSchema,
  type AgentDirective,
  type CommanderSquadState,
  type CommanderTruckSpec,
} from '@warehouse/protocol';
import type { Vehicle } from '@warehouse/sim';
import { ClientStore } from '../../src/state.js';
import { mountAgentDesigner } from '../../src/ui/agentDesigner.js';
import {
  buildCommanderStripView,
  buildCommanderSummaryView,
  COMMANDER_PRESETS,
  describeSquadTruckTask,
  formatCommanderTimer,
  mountCommanderHud,
} from '../../src/ui/commanderHud.js';

class MiniText {
  constructor(public raw: string) {}
  get textContent(): string {
    return this.raw;
  }
}

class MiniClassList {
  private readonly set = new Set<string>();
  constructor(private readonly owner: MiniEl) {}
  syncFrom(raw: string): void {
    this.set.clear();
    for (const tok of raw.split(/\s+/).filter(Boolean)) this.set.add(tok);
  }
  private flush(): void {
    this.owner._className = [...this.set].join(' ');
  }
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
    this.flush();
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.flush();
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(token) : Boolean(force);
    if (next) this.set.add(token);
    else this.set.delete(token);
    this.flush();
    return next;
  }
}

class MiniEl {
  tagName: string;
  _className = '';
  readonly classList: MiniClassList;
  title = '';
  hidden = false;
  disabled = false;
  value = '';
  checked = false;
  selected = false;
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
    this.classList = new MiniClassList(this);
  }
  get className(): string {
    return this._className;
  }
  set className(v: string) {
    this._className = v;
    this.classList.syncFrom(v);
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
  appendChild<T extends MiniEl | MiniText>(node: T): T {
    this.children.push(node);
    return node;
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
  dispatch(type: string, extra: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ target: this, stopPropagation() {}, preventDefault() {}, ...extra });
    }
  }
  click(): void {
    this.dispatch('click');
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

function withFakeDom<T>(fn: () => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (text: string) => new MiniText(text),
  };
  try {
    return fn();
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
  }
}

function fakeSquadVehicle(id: string, over: Partial<Vehicle> = {}): Vehicle {
  const strat = over.strategy ?? 'Steady';
  return {
    id,
    type: 'counterbalance',
    chassis: 'counterbalance',
    strategy: strat,
    human: false,
    autopilot: false,
    isCommanderSquad: true,
    commanderId: 'cmd-1',
    battery: 82,
    state: 'toPick',
    orders: [{ id: 101, bay: 'E2', slot: { zone: 'C' } }],
    cargo: [],
    tactics: { speed: 1.0, respect: 0.85, buffer: 2, chargeAt: 20, batch: 1, flatPath: 0 },
    directive: {
      strategy: strat,
      persona: strat,
      priority: 'zone_focus',
      focusZones: ['C'],
      preferredZones: ['C'],
      focusBays: ['E2'],
      preferredBays: ['E2'],
      summary: `Squad ${strat} · Zone C · Bay E2`,
    },
    target: null,
    ...over,
  } as unknown as Vehicle;
}

function fakeSquadState(over: Partial<CommanderSquadState> = {}): CommanderSquadState {
  return {
    active: true,
    commanderPublicId: 'pub_NOVA',
    commanderName: 'Cmdr Nova',
    runStartedAt: 100,
    runEndsAt: 400,
    squadVids: ['CMD-NOVA-1', 'CMD-NOVA-2', 'CMD-NOVA-3'],
    deliveries: 14,
    onTime: 13,
    incidents: 0,
    score: 486,
    ordersPerHr: 15.0,
    onTimePct: 92.9,
    finished: false,
    ...over,
  };
}

describe('Shift Commander HUD pure viewmodels & presets (Wave 2 Lane 2D)', () => {
  it('validates all 3 squad presets against CommanderTruckSpecSchema', () => {
    expect(COMMANDER_PRESETS.map((p) => p.label)).toEqual([
      'Balanced Triad',
      'Speed Blitz',
      'Hazmat & Bulk',
    ]);
    for (const preset of COMMANDER_PRESETS) {
      expect(preset.trucks).toHaveLength(3);
      for (const spec of preset.trucks) {
        expect(() => CommanderTruckSpecSchema.parse(spec)).not.toThrow();
      }
    }
  });

  it('formats timers, vehicle tasks, live strip view, and post-run summary cleanly', () => {
    expect(formatCommanderTimer(400, 100)).toBe('5:00');
    expect(formatCommanderTimer(400, 128)).toBe('4:32');
    expect(formatCommanderTimer(400, 392.4)).toBe('0:08');
    expect(formatCommanderTimer(400, 420)).toBe('0:00');

    expect(describeSquadTruckTask(fakeSquadVehicle('CMD-1', { state: 'charging', battery: 22 }))).toBe(
      'Charging (22%)',
    );
    expect(
      describeSquadTruckTask(
        fakeSquadVehicle('CMD-1', {
          state: 'toDrop',
          cargo: [{ id: 1, bay: 'E4' } as never, { id: 2, bay: 'E4' } as never],
        }),
      ),
    ).toBe('Delivering 2 pallets → E4');
    expect(describeSquadTruckTask(fakeSquadVehicle('CMD-1', { state: 'toPick' }))).toBe(
      'Picking in Zone C',
    );

    const squad = fakeSquadState();
    const vehicles = [
      fakeSquadVehicle('CMD-NOVA-1', { battery: 78, state: 'toPick' }),
      fakeSquadVehicle('CMD-NOVA-2', { battery: 34, chassis: 'reach', type: 'reach', strategy: 'Batcher', state: 'toCharge' }),
      fakeSquadVehicle('CMD-NOVA-3', { battery: 12, chassis: 'speedster', type: 'turret', strategy: 'Sprinter', state: 'charging' }),
    ];

    const strip = buildCommanderStripView(squad, vehicles, 370);
    expect(strip.timerText).toBe('0:30');
    expect(strip.urgent).toBe(true);
    expect(strip.ordersPerHrText).toBe('15.0/hr');
    expect(strip.onTimePctText).toBe('93%');
    expect(strip.trucks.map((t) => [t.slotLabel, t.batteryTone])).toEqual([
      ['CMD-1', 'good'],
      ['CMD-2', 'warn'],
      ['CMD-3', 'bad'],
    ]);

    const cleanSummary = buildCommanderSummaryView(fakeSquadState({ finished: true, active: false }), 2);
    expect(cleanSummary.hasZeroIncidentBonus).toBe(true);
    expect(cleanSummary.zeroIncidentBonus).toBe(150);
    expect(cleanSummary.bonusLine).toContain('+150');
    expect(cleanSummary.rankText).toBe('#2 Commander League');

    const crashSummary = buildCommanderSummaryView(
      fakeSquadState({ finished: true, active: false, incidents: 2 }),
      null,
    );
    expect(crashSummary.hasZeroIncidentBonus).toBe(false);
    expect(crashSummary.incidentPenalty).toBe(80);
    expect(crashSummary.bonusLine).toContain('-80');
    expect(crashSummary.rankText).toBe('Commander League');
  });
});

describe('Shift Commander HUD DOM lifecycle & Agent Designer quick-tune hook', () => {
  it('supports Squad Setup presets + launch, Live Command Strip + Focus/Inline Quick Tune, and Post-Run Summary + Run Again', () =>
    withFakeDom(() => {
      const modalRoot = new MiniEl('div');
      const stripRoot = new MiniEl('div');
      const started: CommanderTruckSpec[][] = [];
      const ordered: Array<{ vid: string; directive: AgentDirective }> = [];
      const focused: string[] = [];
      const onRunAgain = vi.fn();

      const hud = mountCommanderHud({
        modalRoot: modalRoot as unknown as HTMLElement,
        stripRoot: stripRoot as unknown as HTMLElement,
        callbacks: {
          onStartRun: (trucks) => started.push(trucks),
          onOrder: (vid, directive) => ordered.push({ vid, directive }),
          onFocusTruck: (vid) => focused.push(vid),
          onRunAgain,
        },
      });

      // 1. Setup Sheet opens, preset switches specs, error shows, Launch emits 3 valid specs
      hud.update({
        setupOpen: true,
        squad: null,
        vehicles: [],
        nowT: 100,
        error: 'Maximum active Shift Commanders (2) reached.',
      });
      expect(modalRoot.hidden).toBe(false);
      const errNode = modalRoot.queryAll((e) => e.getAttribute('data-role') === 'commander-setup-error')[0]!;
      expect(errNode.hidden).toBe(false);
      expect(errNode.textContent).toContain('Maximum active Shift Commanders');

      const hazPresetBtn = modalRoot.queryAll((e) => e.getAttribute('data-preset') === 'hazmat_bulk')[0]!;
      hazPresetBtn.click();
      expect(hud.getDraftTrucks()[0]).toMatchObject({
        chassis: 'reach',
        strategy: 'Strategist',
        focusZone: 'Z',
        focusBay: 'RET',
      });

      const launchBtn = modalRoot.queryAll((e) => e.getAttribute('data-action') === 'commander-launch')[0]!;
      launchBtn.click();
      expect(started).toHaveLength(1);
      expect(started[0]).toHaveLength(3);
      for (const spec of started[0]!) {
        expect(() => CommanderTruckSpecSchema.parse(spec)).not.toThrow();
      }

      // 2. Live Squad Command Strip renders timer, KPIs, 3 clickable truck cards, Focus Camera & inline Quick Tune
      const vehicles = [
        fakeSquadVehicle('CMD-NOVA-1', { battery: 90 }),
        fakeSquadVehicle('CMD-NOVA-2', { battery: 40, strategy: 'Batcher' }),
        fakeSquadVehicle('CMD-NOVA-3', { battery: 15, strategy: 'Sprinter' }),
      ];
      hud.update({
        setupOpen: false,
        squad: fakeSquadState(),
        vehicles,
        nowT: 220,
      });
      expect(stripRoot.hidden).toBe(false);
      expect(modalRoot.hidden).toBe(true);

      const timerNode = stripRoot.queryAll((e) => e.getAttribute('data-role') === 'commander-timer')[0]!;
      expect(timerNode.textContent).toBe('3:00');

      const focusBtn2 = stripRoot.queryAll(
        (e) => e.getAttribute('data-action') === 'commander-focus' && e.getAttribute('data-slot') === '1',
      )[0]!;
      focusBtn2.click();
      expect(focused).toEqual(['CMD-NOVA-2']);

      const tuneBtn1 = stripRoot.queryAll(
        (e) => e.getAttribute('data-action') === 'commander-tune' && e.getAttribute('data-slot') === '0',
      )[0]!;
      tuneBtn1.click();
      const inlinePanel = stripRoot.queryAll((e) => e.getAttribute('data-role') === 'commander-inline-tune')[0]!;
      expect(inlinePanel.hidden).toBe(false);

      const pickP0Btn = stripRoot.queryAll((e) => e.getAttribute('data-inline-task') === 'pick_p0')[0]!;
      pickP0Btn.click();
      expect(ordered).toHaveLength(1);
      expect(ordered[0]!.vid).toBe('CMD-NOVA-1');
      expect(ordered[0]!.directive.immediateTask).toBe('pick_p0');
      expect(() => AgentDirectiveSchema.parse(ordered[0]!.directive)).not.toThrow();

      // 3. Post-Run Summary renders final stats, rank, zero-incident bonus, and Run Again re-opens Setup Sheet
      hud.update({
        setupOpen: false,
        squad: fakeSquadState({ active: false, finished: true, score: 512, deliveries: 20, onTime: 20, incidents: 0 }),
        vehicles: [],
        nowT: 400,
        leaderboardRank: 1,
      });
      expect(stripRoot.hidden).toBe(true);
      expect(modalRoot.hidden).toBe(false);
      const summaryView = modalRoot.queryAll((e) => e.getAttribute('data-view') === 'commander-summary')[0]!;
      expect(summaryView.hidden).toBe(false);
      expect(summaryView.textContent).toContain('512');
      expect(summaryView.textContent).toContain('#1 Commander League');
      expect(summaryView.textContent).toContain('+150 pts Zero-Incident Bonus');

      const runAgainBtn = modalRoot.queryAll((e) => e.getAttribute('data-action') === 'commander-run-again')[0]!;
      runAgainBtn.click();
      expect(onRunAgain).toHaveBeenCalledTimes(1);
      const setupView = modalRoot.queryAll((e) => e.getAttribute('data-view') === 'commander-setup')[0]!;
      expect(setupView.hidden).toBe(false);
    }));

  it('delegates Quick Tune to Agent Designer squad hook while keeping personal Co-Pilot behavior intact', () =>
    withFakeDom(() => {
      const adOverlay = new MiniEl('div');
      adOverlay.hidden = true;
      const personalCommands: unknown[] = [];
      const squadOrders: Array<{ vid: string; directive: AgentDirective }> = [];

      const store = new ClientStore();
      const ad = mountAgentDesigner(adOverlay as unknown as HTMLElement, {
        store,
        actions: {
          agentCommand: (opts: unknown) => personalCommands.push(opts),
          setAutopilot: vi.fn(),
          showAgentDesigner: (open: boolean) => {
            store.ui.agentDesignerOpen = open;
          },
        },
      } as never);

      const modalRoot = new MiniEl('div');
      const stripRoot = new MiniEl('div');
      const hud = mountCommanderHud({
        modalRoot: modalRoot as unknown as HTMLElement,
        stripRoot: stripRoot as unknown as HTMLElement,
        agentDesigner: ad,
        callbacks: {
          onStartRun: vi.fn(),
          onOrder: (vid, directive) => squadOrders.push({ vid, directive }),
        },
      });

      const squadVeh = fakeSquadVehicle('CMD-NOVA-2', { strategy: 'Batcher' });
      hud.update({
        setupOpen: false,
        squad: fakeSquadState(),
        vehicles: [fakeSquadVehicle('CMD-NOVA-1'), squadVeh, fakeSquadVehicle('CMD-NOVA-3')],
        nowT: 150,
      });

      // Clicking Quick Tune on truck 2 opens Agent Designer in squad mode
      const tuneBtn2 = stripRoot.queryAll(
        (e) => e.getAttribute('data-action') === 'commander-tune' && e.getAttribute('data-slot') === '1',
      )[0]!;
      tuneBtn2.click();

      expect(ad.getSquadTargetVid()).toBe('CMD-NOVA-2');
      expect(adOverlay.hidden).toBe(false);
      expect(adOverlay.textContent).toContain('CMD-NOVA-2');
      expect(adOverlay.textContent).toContain('Apply Squad Order');
      const manualBtn = adOverlay.queryAll((e) => e.getAttribute('id') === 'agent-manual-btn')[0]!;
      expect(manualBtn.hidden).toBe(true);

      // Deploying from Agent Designer sends squad order via onOrder (NEVER personal agentCommand)
      const deployBtn = adOverlay.queryAll((e) => e.getAttribute('id') === 'agent-deploy-btn')[0]!;
      deployBtn.click();
      expect(personalCommands).toHaveLength(0);
      expect(squadOrders).toHaveLength(1);
      expect(squadOrders[0]!.vid).toBe('CMD-NOVA-2');
      expect(squadOrders[0]!.directive.strategy).toBe('Batcher');
      expect(() => AgentDirectiveSchema.parse(squadOrders[0]!.directive)).not.toThrow();

      // Quick Intent Pill in squad mode also routes to onOrder
      const p0Pill = adOverlay.queryAll((e) => e.getAttribute('data-intent-id') === 'p0_responder')[0]!;
      p0Pill.click();
      expect(squadOrders).toHaveLength(2);
      expect(squadOrders[1]!.directive.priority).toBe('p0_first');
      expect(personalCommands).toHaveLength(0);

      // Clearing squad target restores normal personal Co-Pilot mode cleanly
      ad.clearSquadTarget();
      expect(ad.getSquadTargetVid()).toBeNull();
      store.ui.agentDesignerOpen = true;
      ad.update();
      expect(manualBtn.hidden).toBe(false);
      expect(deployBtn.textContent).toContain('Deploy Co-Pilot Directive');
      deployBtn.click();
      expect(personalCommands).toHaveLength(1);
    }));
});
