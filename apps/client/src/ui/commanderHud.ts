/**
 * Shift Commander Mode HUD (`commanderHud.ts`):
 *  1. Workspace-tight Squad Setup Sheet (3 trucks: Chassis × Strategy × Zone/Bay focus + 1-click presets)
 *  2. Compact Live Squad Command Strip in Floor View (5:00 timer, live Orders/Hr, On-Time %, Incidents,
 *     3 clickable CMD-1/2/3 cards with battery bar, task readout, Focus Camera, and Quick Tune)
 *  3. Post-Run Commander Summary (final Score, Orders/Hr, On-Time %, Zero-Incident Bonus, League Rank, Run Again)
 */
import {
  COMMANDER_STRATEGIES,
  FORKLIFT_CLASSES,
  type AgentDirective,
  type CommanderSquadState,
  type CommanderStrategy,
  type CommanderTruckSpec,
  type ForkliftClass,
} from '@warehouse/protocol';
import type { Vehicle } from '@warehouse/sim';
import type { AgentDesignerModule } from './agentDesigner.js';
import { el, setText } from './dom.js';

export const COMMANDER_ZERO_INCIDENT_BONUS = 150;
export const COMMANDER_INCIDENT_PENALTY = 40;
export const COMMANDER_URGENT_SEC = 45;

export interface CommanderSelectOption<T extends string = string> {
  id: T;
  label: string;
}

export const COMMANDER_CHASSIS_OPTIONS: readonly CommanderSelectOption<ForkliftClass>[] = [
  { id: 'counterbalance', label: 'Counterbalance' },
  { id: 'reach', label: 'Reach Truck' },
  { id: 'speedster', label: 'Speedster' },
];

export const COMMANDER_STRATEGY_OPTIONS: readonly CommanderSelectOption<CommanderStrategy>[] =
  COMMANDER_STRATEGIES.map((s) => ({ id: s, label: s }));

export const COMMANDER_ZONE_OPTIONS: readonly CommanderSelectOption[] = [
  { id: '', label: 'Any Zone' },
  { id: 'A', label: 'Zone A' },
  { id: 'B', label: 'Zone B' },
  { id: 'C', label: 'Zone C' },
  { id: 'D', label: 'Zone D' },
  { id: 'E', label: 'Zone E' },
  { id: 'F', label: 'Zone F' },
  { id: 'U', label: 'Zone U · High-Bay' },
  { id: 'W', label: 'Zone W · Cold' },
  { id: 'X', label: 'Zone X · Bulk' },
  { id: 'Z', label: 'Zone Z · Hazmat' },
];

export const COMMANDER_BAY_OPTIONS: readonly CommanderSelectOption[] = [
  { id: '', label: 'Auto Bay' },
  { id: 'E1', label: 'Bay E1' },
  { id: 'E2', label: 'Bay E2' },
  { id: 'E3', label: 'Bay E3' },
  { id: 'E4', label: 'Bay E4' },
  { id: 'E5', label: 'Bay E5' },
  { id: 'E6', label: 'Bay E6' },
  { id: 'RET', label: 'Bay RET' },
];

export interface CommanderSquadPreset {
  id: string;
  label: string;
  desc: string;
  trucks: readonly [CommanderTruckSpec, CommanderTruckSpec, CommanderTruckSpec];
}

export const COMMANDER_PRESETS: readonly CommanderSquadPreset[] = [
  {
    id: 'balanced_triad',
    label: 'Balanced Triad',
    desc: 'All-around floor coverage with steady anchor, zone sweeper, and express runner.',
    trucks: [
      { chassis: 'counterbalance', strategy: 'Steady' },
      { chassis: 'reach', strategy: 'Batcher', focusZone: 'C' },
      { chassis: 'speedster', strategy: 'Sprinter', focusBay: 'E1' },
    ],
  },
  {
    id: 'speed_blitz',
    label: 'Speed Blitz',
    desc: 'High-tempo sprint squad pushing rapid dock turns on east bays.',
    trucks: [
      { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'A', focusBay: 'E1' },
      { chassis: 'speedster', strategy: 'Opportunist', focusZone: 'B', focusBay: 'E2' },
      { chassis: 'counterbalance', strategy: 'Sprinter' },
    ],
  },
  {
    id: 'hazmat_bulk',
    label: 'Hazmat & Bulk',
    desc: 'Specialty district squad targeting Hazmat (Z), Bulk (X), and Cold (W) runs.',
    trucks: [
      { chassis: 'reach', strategy: 'Strategist', focusZone: 'Z', focusBay: 'RET' },
      { chassis: 'counterbalance', strategy: 'Batcher', focusZone: 'X', focusBay: 'E4' },
      { chassis: 'counterbalance', strategy: 'Steady', focusZone: 'W', focusBay: 'E3' },
    ],
  },
];

export interface CommanderTruckCardView {
  slotIndex: number;
  slotLabel: string;
  vid: string;
  chassisLabel: string;
  strategy: string;
  batteryPct: number;
  batteryTone: 'good' | 'warn' | 'bad';
  taskText: string;
  focusText: string;
  online: boolean;
}

export interface CommanderStripView {
  timerText: string;
  remainingMin: number;
  urgent: boolean;
  score: number;
  deliveries: number;
  ordersPerHrText: string;
  onTimePctText: string;
  incidents: number;
  trucks: CommanderTruckCardView[];
}

export interface CommanderSummaryView {
  commanderName: string;
  score: number;
  deliveries: number;
  onTime: number;
  incidents: number;
  ordersPerHrText: string;
  onTimePctText: string;
  zeroIncidentBonus: number;
  incidentPenalty: number;
  hasZeroIncidentBonus: boolean;
  bonusLine: string;
  rankText: string;
}

/** Format remaining Shift Commander time (`runEndsAt - nowT`, where 1 game-min = 1 real sec at 10 Hz) as `M:SS`. */
export function formatCommanderTimer(runEndsAt: number, nowT: number): string {
  const leftSec = Math.max(0, Math.ceil(runEndsAt - nowT));
  const mins = Math.floor(leftSec / 60);
  const secs = leftSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/** Plain-English live task summary for one squad truck. */
export function describeSquadTruckTask(
  v:
    | Pick<Vehicle, 'state' | 'orders' | 'cargo' | 'battery' | 'target' | 'directive'>
    | null
    | undefined,
): string {
  if (!v) return 'Standing by';
  if (v.state === 'charging') return `Charging (${Math.round(v.battery)}%)`;
  if (v.state === 'toCharge') return 'Heading to charger';
  if (v.state === 'dropping' || (v.state === 'toDrop' && v.cargo.length > 0)) {
    const bay = v.cargo[0]?.bay ?? v.target?.bay ?? '';
    const count = v.cargo.length || 1;
    const palletText = count === 1 ? '1 pallet' : `${count} pallets`;
    return bay ? `Delivering ${palletText} → ${bay}` : `Delivering ${palletText}`;
  }
  if (v.state === 'picking' || v.state === 'toPick') {
    const zone = v.orders[0]?.slot?.zone ?? v.target?.order?.slot?.zone;
    return zone ? `Picking in Zone ${zone}` : 'Picking order';
  }
  if (v.cargo.length > 0) {
    return `Hauling ${v.cargo.length} pallet${v.cargo.length === 1 ? '' : 's'}`;
  }
  return 'Awaiting order';
}

function chassisLabelOf(v: Pick<Vehicle, 'chassis' | 'type'> | null | undefined): string {
  const c = v?.chassis;
  if (c === 'reach' || v?.type === 'reach') return 'Reach';
  if (c === 'speedster' || v?.type === 'turret') return 'Speedster';
  return 'Counterbalance';
}

function focusLabelOf(v: Pick<Vehicle, 'directive'> | null | undefined): string {
  const d = v?.directive;
  if (!d) return '';
  const parts: string[] = [];
  const zones = d.focusZones?.length ? d.focusZones : d.preferredZones ?? [];
  const bays = d.focusBays?.length ? d.focusBays : d.preferredBays ?? [];
  if (zones.length) parts.push(`Z:${zones.join(',')}`);
  if (bays.length) parts.push(`B:${bays.join(',')}`);
  return parts.join(' · ');
}

/** Pure view-model builder for the Live Squad Command Strip. */
export function buildCommanderStripView(
  squad: CommanderSquadState,
  vehicles: readonly Vehicle[],
  nowT: number,
): CommanderStripView {
  const remainingMin = Math.max(0, squad.runEndsAt - nowT);
  const byId = new Map<string, Vehicle>();
  for (const v of vehicles) byId.set(v.id, v);

  const trucks: CommanderTruckCardView[] = [0, 1, 2].map((idx) => {
    const vid = squad.squadVids[idx] ?? `CMD-${idx + 1}`;
    const v = byId.get(vid) ?? null;
    const batteryPct = v ? Math.max(0, Math.min(100, Math.round(v.battery))) : 0;
    const batteryTone: 'good' | 'warn' | 'bad' =
      batteryPct < 20 ? 'bad' : batteryPct < 45 ? 'warn' : 'good';
    return {
      slotIndex: idx,
      slotLabel: `CMD-${idx + 1}`,
      vid,
      chassisLabel: chassisLabelOf(v),
      strategy: v?.strategy ?? 'Steady',
      batteryPct,
      batteryTone,
      taskText: describeSquadTruckTask(v),
      focusText: focusLabelOf(v),
      online: Boolean(v),
    };
  });

  return {
    timerText: formatCommanderTimer(squad.runEndsAt, nowT),
    remainingMin,
    urgent: remainingMin > 0 && remainingMin <= COMMANDER_URGENT_SEC,
    score: Math.round(squad.score),
    deliveries: squad.deliveries,
    ordersPerHrText: `${squad.ordersPerHr.toFixed(1)}/hr`,
    onTimePctText: squad.deliveries > 0 ? `${Math.round(squad.onTimePct)}%` : '—',
    incidents: squad.incidents,
    trucks,
  };
}

/** Pure view-model builder for the Post-Run Commander Summary modal. */
export function buildCommanderSummaryView(
  squad: CommanderSquadState,
  leaderboardRank?: number | null,
): CommanderSummaryView {
  const hasZeroIncidentBonus = squad.incidents === 0 && squad.deliveries > 0;
  const zeroIncidentBonus = hasZeroIncidentBonus ? COMMANDER_ZERO_INCIDENT_BONUS : 0;
  const incidentPenalty = squad.incidents > 0 ? squad.incidents * COMMANDER_INCIDENT_PENALTY : 0;

  let bonusLine: string;
  if (hasZeroIncidentBonus) {
    bonusLine = `+${zeroIncidentBonus} pts Zero-Incident Bonus`;
  } else if (incidentPenalty > 0) {
    bonusLine = `-${incidentPenalty} pts (${squad.incidents} incident${squad.incidents === 1 ? '' : 's'})`;
  } else {
    bonusLine = 'No deliveries completed';
  }

  const rankText =
    typeof leaderboardRank === 'number' && Number.isFinite(leaderboardRank) && leaderboardRank > 0
      ? `#${Math.round(leaderboardRank)} Commander League`
      : 'Commander League';

  return {
    commanderName: squad.commanderName || 'Commander',
    score: Math.round(squad.score),
    deliveries: squad.deliveries,
    onTime: squad.onTime,
    incidents: squad.incidents,
    ordersPerHrText: `${squad.ordersPerHr.toFixed(1)}/hr`,
    onTimePctText: squad.deliveries > 0 ? `${Math.round(squad.onTimePct)}%` : '—',
    zeroIncidentBonus,
    incidentPenalty,
    hasZeroIncidentBonus,
    bonusLine,
    rankText,
  };
}

/** Cleanly normalize a 3-truck setup draft into schema-valid `CommanderTruckSpec[]`. */
export function sanitizeTruckDrafts(drafts: readonly CommanderTruckSpec[]): CommanderTruckSpec[] {
  const fallback = COMMANDER_PRESETS[0]!.trucks;
  return [0, 1, 2].map((i) => {
    const raw = drafts[i] ?? fallback[i]!;
    const chassis: ForkliftClass = (FORKLIFT_CLASSES as readonly string[]).includes(raw.chassis)
      ? raw.chassis
      : 'counterbalance';
    const strategy: CommanderStrategy = (COMMANDER_STRATEGIES as readonly string[]).includes(
      raw.strategy,
    )
      ? raw.strategy
      : 'Steady';
    const focusZone = raw.focusZone?.trim().toUpperCase() || undefined;
    const focusBay = raw.focusBay?.trim().toUpperCase() || undefined;
    return {
      chassis,
      strategy,
      ...(focusZone ? { focusZone } : {}),
      ...(focusBay ? { focusBay } : {}),
    };
  });
}

export interface CommanderHudCallbacks {
  onStartRun: (trucks: CommanderTruckSpec[]) => void;
  onOrder: (vid: string, directive: AgentDirective) => void;
  onFocusTruck?: (vid: string) => void;
  onQuickTune?: (vid: string, vehicle: Vehicle | null) => void;
  onCloseSetup?: () => void;
  onDismissSummary?: () => void;
  onRunAgain?: () => void;
}

export interface CommanderHudMountOptions {
  /** Overlay container for the Squad Setup Sheet & Post-Run Summary modals. */
  modalRoot: HTMLElement;
  /** Floor-view container for the compact Live Squad Command Strip. */
  stripRoot: HTMLElement;
  /** Integration callbacks (WS send, camera follow, setup/summary dismissal). */
  callbacks: CommanderHudCallbacks;
  /** Optional Agent Designer module handle to delegate Quick Tune clicks directly. */
  agentDesigner?: Pick<AgentDesignerModule, 'openForSquadTruck' | 'clearSquadTarget'> | null;
}

export interface CommanderHudStateInput {
  setupOpen: boolean;
  squad: CommanderSquadState | null;
  vehicles: readonly Vehicle[];
  nowT: number;
  leaderboardRank?: number | null;
  error?: string | null;
  focusedVid?: string | null;
}

export interface CommanderHudHandle {
  update(input: CommanderHudStateInput): void;
  openSetup(presetId?: string): void;
  closeSetup(): void;
  getDraftTrucks(): CommanderTruckSpec[];
  openInlineTune(vid: string): void;
  closeInlineTune(): void;
  destroy(): void;
}

function populateSelect(
  select: HTMLSelectElement,
  options: readonly CommanderSelectOption[],
  value: string,
): void {
  const nodes = options.map((opt) => {
    const o = el('option', { text: opt.label, attrs: { value: opt.id } });
    o.value = opt.id;
    o.selected = opt.id === value;
    return o;
  });
  select.replaceChildren(...nodes);
  select.value = value;
}

export function mountCommanderHud(opts: CommanderHudMountOptions): CommanderHudHandle {
  const { modalRoot, stripRoot, callbacks, agentDesigner } = opts;

  let draftTrucks: CommanderTruckSpec[] = sanitizeTruckDrafts(COMMANDER_PRESETS[0]!.trucks);
  let activePresetId: string | null = COMMANDER_PRESETS[0]!.id;
  let localSetupOpen: boolean | null = null;
  let dismissedFinishedAt: number | null = null;
  let inlineTuneVid: string | null = null;
  let lastInput: CommanderHudStateInput = {
    setupOpen: false,
    squad: null,
    vehicles: [],
    nowT: 0,
  };

  // =========================================================================
  // 1. SQUAD SETUP SHEET
  // =========================================================================
  const setupErrorEl = el('div', {
    class: 'cm-error',
    attrs: { role: 'alert', 'data-role': 'commander-setup-error' },
  });
  setupErrorEl.hidden = true;

  const presetButtons = new Map<string, HTMLButtonElement>();
  const presetRow = el('div', { class: 'cm-presets', attrs: { 'data-role': 'commander-presets' } });

  interface TruckRowControls {
    chassisSelect: HTMLSelectElement;
    strategySelect: HTMLSelectElement;
    zoneSelect: HTMLSelectElement;
    baySelect: HTMLSelectElement;
  }
  const truckControls: TruckRowControls[] = [];
  const truckListEl = el('div', { class: 'cm-truck-setup-list' });

  const syncSetupControls = (): void => {
    for (const [id, btn] of presetButtons) {
      const on = id === activePresetId;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    for (let i = 0; i < 3; i++) {
      const spec = draftTrucks[i]!;
      const ctrl = truckControls[i]!;
      ctrl.chassisSelect.value = spec.chassis;
      ctrl.strategySelect.value = spec.strategy;
      ctrl.zoneSelect.value = spec.focusZone ?? '';
      ctrl.baySelect.value = spec.focusBay ?? '';
    }
  };

  for (const preset of COMMANDER_PRESETS) {
    const btn = el(
      'button',
      {
        class: 'btn sm cm-preset-btn',
        title: preset.desc,
        attrs: { type: 'button', 'data-preset': preset.id },
        onClick: () => {
          activePresetId = preset.id;
          draftTrucks = sanitizeTruckDrafts(preset.trucks);
          syncSetupControls();
        },
      },
      [el('span', { class: 'cm-preset-title', text: preset.label })],
    );
    presetButtons.set(preset.id, btn);
    presetRow.append(btn);
  }

  for (let i = 0; i < 3; i++) {
    const idx = i;
    const spec = draftTrucks[idx]!;
    const chassisSelect = el('select', {
      class: 'cm-select',
      attrs: { 'aria-label': `Truck ${idx + 1} chassis`, 'data-truck-field': 'chassis', 'data-slot': String(idx) },
    });
    populateSelect(chassisSelect, COMMANDER_CHASSIS_OPTIONS, spec.chassis);
    chassisSelect.addEventListener('change', () => {
      activePresetId = null;
      draftTrucks[idx] = { ...draftTrucks[idx]!, chassis: chassisSelect.value as ForkliftClass };
      syncSetupControls();
    });

    const strategySelect = el('select', {
      class: 'cm-select',
      attrs: { 'aria-label': `Truck ${idx + 1} strategy`, 'data-truck-field': 'strategy', 'data-slot': String(idx) },
    });
    populateSelect(strategySelect, COMMANDER_STRATEGY_OPTIONS, spec.strategy);
    strategySelect.addEventListener('change', () => {
      activePresetId = null;
      draftTrucks[idx] = { ...draftTrucks[idx]!, strategy: strategySelect.value as CommanderStrategy };
      syncSetupControls();
    });

    const zoneSelect = el('select', {
      class: 'cm-select',
      attrs: { 'aria-label': `Truck ${idx + 1} zone focus`, 'data-truck-field': 'focusZone', 'data-slot': String(idx) },
    });
    populateSelect(zoneSelect, COMMANDER_ZONE_OPTIONS, spec.focusZone ?? '');
    zoneSelect.addEventListener('change', () => {
      activePresetId = null;
      const val = zoneSelect.value || undefined;
      draftTrucks[idx] = { ...draftTrucks[idx]!, focusZone: val };
      syncSetupControls();
    });

    const baySelect = el('select', {
      class: 'cm-select',
      attrs: { 'aria-label': `Truck ${idx + 1} bay focus`, 'data-truck-field': 'focusBay', 'data-slot': String(idx) },
    });
    populateSelect(baySelect, COMMANDER_BAY_OPTIONS, spec.focusBay ?? '');
    baySelect.addEventListener('change', () => {
      activePresetId = null;
      const val = baySelect.value || undefined;
      draftTrucks[idx] = { ...draftTrucks[idx]!, focusBay: val };
      syncSetupControls();
    });

    truckControls.push({ chassisSelect, strategySelect, zoneSelect, baySelect });

    const row = el('div', { class: 'cm-truck-row', attrs: { 'data-setup-slot': String(idx) } }, [
      el('div', { class: 'cm-truck-slot-badge mono', text: `CMD-${idx + 1}` }),
      el('label', { class: 'cm-field' }, [el('span', { class: 'cm-field-lbl', text: 'Chassis' }), chassisSelect]),
      el('label', { class: 'cm-field' }, [el('span', { class: 'cm-field-lbl', text: 'Strategy' }), strategySelect]),
      el('label', { class: 'cm-field' }, [el('span', { class: 'cm-field-lbl', text: 'Zone' }), zoneSelect]),
      el('label', { class: 'cm-field' }, [el('span', { class: 'cm-field-lbl', text: 'Bay' }), baySelect]),
    ]);
    truckListEl.append(row);
  }

  const setupCloseBtn = el('button', {
    class: 'btn sm cm-close-btn',
    text: 'Close',
    attrs: { type: 'button', 'data-action': 'commander-close-setup' },
    onClick: () => {
      localSetupOpen = false;
      callbacks.onCloseSetup?.();
      renderModals();
    },
  });

  const launchBtn = el('button', {
    class: 'btn primary cm-launch-btn',
    text: 'Launch 5-Min Shift',
    attrs: { type: 'button', 'data-action': 'commander-launch' },
    onClick: () => {
      const clean = sanitizeTruckDrafts(draftTrucks);
      localSetupOpen = false;
      callbacks.onStartRun(clean);
      renderModals();
    },
  });

  const setupCard = el(
    'div',
    {
      class: 'hud modal-card cm-sheet',
      attrs: { role: 'dialog', 'aria-label': 'Shift Commander Squad Setup', 'data-view': 'commander-setup' },
    },
    [
      el('header', { class: 'cm-head' }, [
        el('div', { class: 'cm-head-titles' }, [
          el('span', { class: 'cm-eyebrow', text: 'SHIFT COMMANDER · 5-MIN AI SQUAD' }),
          el('h2', { text: 'Configure Your 3-Truck Squad' }),
          el('p', {
            class: 'cm-sub',
            text: 'Assign chassis, AI strategy, and district focus. Direct trucks live from Floor View.',
          }),
        ]),
        setupCloseBtn,
      ]),
      setupErrorEl,
      el('div', { class: 'cm-section' }, [
        el('div', { class: 'cm-section-label', text: 'Quick Presets' }),
        presetRow,
      ]),
      el('div', { class: 'cm-section' }, [
        el('div', { class: 'cm-section-label', text: 'Squad Roster (3 Trucks)' }),
        truckListEl,
      ]),
      el('footer', { class: 'cm-foot' }, [
        el('span', {
          class: 'cm-foot-note',
          text: 'Score = Orders/Hr × 10 + On-Time % × 2 + 150 Zero-Incident Bonus',
        }),
        launchBtn,
      ]),
    ],
  );
  syncSetupControls();

  // =========================================================================
  // 2. POST-RUN COMMANDER SUMMARY MODAL
  // =========================================================================
  const summaryRankPill = el('span', { class: 'cm-rank-pill', text: 'Commander League' });
  const summaryScoreVal = el('div', { class: 'cm-hero-score mono', text: '0' });
  const summaryOphVal = el('strong', { class: 'mono', text: '0.0/hr' });
  const summaryOnTimeVal = el('strong', { class: 'mono', text: '—' });
  const summaryDelivVal = el('strong', { class: 'mono', text: '0' });
  const summaryIncVal = el('strong', { class: 'mono', text: '0' });
  const summaryBonusEl = el('div', {
    class: 'cm-bonus-line',
    attrs: { 'data-role': 'commander-summary-bonus' },
    text: '',
  });

  const summaryCloseBtn = el('button', {
    class: 'btn sm',
    text: 'Close',
    attrs: { type: 'button', 'data-action': 'commander-dismiss-summary' },
    onClick: () => {
      if (lastInput.squad) dismissedFinishedAt = lastInput.squad.runEndsAt;
      callbacks.onDismissSummary?.();
      renderModals();
    },
  });

  const runAgainBtn = el('button', {
    class: 'btn primary',
    text: 'Run Again',
    attrs: { type: 'button', 'data-action': 'commander-run-again' },
    onClick: () => {
      if (lastInput.squad) dismissedFinishedAt = lastInput.squad.runEndsAt;
      localSetupOpen = true;
      callbacks.onRunAgain?.();
      renderModals();
    },
  });

  const summaryCard = el(
    'div',
    {
      class: 'hud modal-card cm-summary',
      attrs: { role: 'dialog', 'aria-label': 'Shift Commander Summary', 'data-view': 'commander-summary' },
    },
    [
      el('header', { class: 'cm-head' }, [
        el('div', { class: 'cm-head-titles' }, [
          el('span', { class: 'cm-eyebrow', text: 'SHIFT COMPLETE' }),
          el('h2', { text: 'Commander Debrief' }),
        ]),
        summaryRankPill,
      ]),
      el('div', { class: 'cm-hero-box' }, [
        el('span', { class: 'cm-hero-label', text: 'Final Squad Score' }),
        summaryScoreVal,
        summaryBonusEl,
      ]),
      el('div', { class: 'cm-stats-grid' }, [
        el('div', { class: 'cm-stat-cell' }, [el('span', { text: 'Orders/Hr' }), summaryOphVal]),
        el('div', { class: 'cm-stat-cell' }, [el('span', { text: 'On-Time %' }), summaryOnTimeVal]),
        el('div', { class: 'cm-stat-cell' }, [el('span', { text: 'Deliveries' }), summaryDelivVal]),
        el('div', { class: 'cm-stat-cell' }, [el('span', { text: 'Incidents' }), summaryIncVal]),
      ]),
      el('footer', { class: 'cm-foot' }, [summaryCloseBtn, runAgainBtn]),
    ],
  );

  modalRoot.classList.add('cm-overlay');
  modalRoot.hidden = true;
  modalRoot.replaceChildren(setupCard, summaryCard);

  // =========================================================================
  // 3. LIVE SQUAD COMMAND STRIP (FLOOR VIEW) + INLINE QUICK-TUNE POPOVER
  // =========================================================================
  const timerEl = el('strong', { class: 'cm-timer mono', attrs: { 'data-role': 'commander-timer' }, text: '5:00' });
  const liveOphEl = el('strong', { class: 'mono', attrs: { 'data-role': 'commander-oph' }, text: '0.0/hr' });
  const liveOnTimeEl = el('strong', { class: 'mono', attrs: { 'data-role': 'commander-ontime' }, text: '—' });
  const liveIncEl = el('strong', { class: 'mono', attrs: { 'data-role': 'commander-incidents' }, text: '0' });
  const liveScoreEl = el('strong', { class: 'mono', attrs: { 'data-role': 'commander-score' }, text: '0' });

  interface StripCardNodes {
    root: HTMLElement;
    slotEl: HTMLElement;
    vidEl: HTMLElement;
    metaEl: HTMLElement;
    batFill: HTMLElement;
    batTxt: HTMLElement;
    taskEl: HTMLElement;
    focusBtn: HTMLButtonElement;
    tuneBtn: HTMLButtonElement;
    currentVid: string;
  }

  const cardNodes: StripCardNodes[] = [];
  const cardsWrap = el('div', { class: 'cm-cards-row' });

  const openQuickTuneFor = (vid: string): void => {
    const veh = lastInput.vehicles.find((v) => v.id === vid) ?? null;
    if (callbacks.onQuickTune) {
      callbacks.onQuickTune(vid, veh);
      return;
    }
    if (agentDesigner) {
      agentDesigner.openForSquadTruck({
        vid,
        vehicle: veh,
        onOrder: callbacks.onOrder,
      });
      return;
    }
    inlineTuneVid = inlineTuneVid === vid ? null : vid;
    syncInlineTuneForm();
  };

  for (let i = 0; i < 3; i++) {
    const slotEl = el('span', { class: 'cm-card-slot mono', text: `CMD-${i + 1}` });
    const vidEl = el('span', { class: 'cm-card-vid mono', text: '' });
    const metaEl = el('span', { class: 'cm-card-meta', text: '' });
    const batFill = el('span', { class: 'cm-bat-fill' });
    const batTxt = el('span', { class: 'cm-bat-txt mono', text: '100%' });
    const taskEl = el('div', { class: 'cm-card-task', text: 'Standing by' });

    const nodeRef: StripCardNodes = {
      root: null as unknown as HTMLElement,
      slotEl,
      vidEl,
      metaEl,
      batFill,
      batTxt,
      taskEl,
      focusBtn: null as unknown as HTMLButtonElement,
      tuneBtn: null as unknown as HTMLButtonElement,
      currentVid: `CMD-${i + 1}`,
    };

    const focusBtn = el('button', {
      class: 'btn sm cm-card-btn',
      text: 'Focus Camera',
      attrs: { type: 'button', 'data-action': 'commander-focus', 'data-slot': String(i) },
      onClick: (ev) => {
        ev.stopPropagation();
        callbacks.onFocusTruck?.(nodeRef.currentVid);
      },
    });
    const tuneBtn = el('button', {
      class: 'btn sm cm-card-btn cm-tune-btn',
      text: 'Quick Tune',
      attrs: { type: 'button', 'data-action': 'commander-tune', 'data-slot': String(i) },
      onClick: (ev) => {
        ev.stopPropagation();
        openQuickTuneFor(nodeRef.currentVid);
      },
    });
    nodeRef.focusBtn = focusBtn;
    nodeRef.tuneBtn = tuneBtn;

    const root = el(
      'div',
      {
        class: 'cm-truck-card',
        attrs: { 'data-card-slot': String(i), role: 'group', 'aria-label': `Squad truck ${i + 1}` },
        onClick: () => callbacks.onFocusTruck?.(nodeRef.currentVid),
      },
      [
        el('div', { class: 'cm-card-head' }, [slotEl, vidEl, metaEl]),
        el('div', { class: 'cm-bat-row' }, [
          el('div', { class: 'cm-bat-track' }, [batFill]),
          batTxt,
        ]),
        taskEl,
        el('div', { class: 'cm-card-actions' }, [focusBtn, tuneBtn]),
      ],
    );
    nodeRef.root = root;
    cardNodes.push(nodeRef);
    cardsWrap.append(root);
  }

  // Built-in compact Inline Quick-Tune drawer (used when Agent Designer isn't attached or via openInlineTune)
  const tuneTitleEl = el('strong', { class: 'mono', text: 'Quick Tune' });
  const tuneStrategySel = el('select', {
    class: 'cm-select',
    attrs: { 'aria-label': 'Squad truck strategy', 'data-inline-field': 'strategy' },
  });
  populateSelect(tuneStrategySel, COMMANDER_STRATEGY_OPTIONS, 'Steady');

  const tuneZoneSel = el('select', {
    class: 'cm-select',
    attrs: { 'aria-label': 'Squad truck zone focus', 'data-inline-field': 'zone' },
  });
  populateSelect(tuneZoneSel, COMMANDER_ZONE_OPTIONS, '');

  const tuneBaySel = el('select', {
    class: 'cm-select',
    attrs: { 'aria-label': 'Squad truck bay focus', 'data-inline-field': 'bay' },
  });
  populateSelect(tuneBaySel, COMMANDER_BAY_OPTIONS, '');

  const sendInlineDirective = (
    immediateTask: 'auto' | 'pick_p0' | 'deliver_cargo' | 'charge_now' = 'auto',
  ): void => {
    if (!inlineTuneVid) return;
    const strategy = tuneStrategySel.value as CommanderStrategy;
    const zone = tuneZoneSel.value || undefined;
    const bay = tuneBaySel.value || undefined;
    const priority =
      immediateTask === 'pick_p0'
        ? 'p0_first'
        : zone
          ? 'zone_focus'
          : bay
            ? 'bay_focus'
            : 'balanced';
    const directive: AgentDirective = {
      strategy,
      persona: strategy,
      priority,
      focusZones: zone ? [zone] : [],
      focusBays: bay ? [bay] : [],
      ...(zone ? { preferredZone: zone } : {}),
      ...(bay ? { preferredBay: bay } : {}),
      immediateTask,
      summary: `${strategy}${zone ? ` · Zone ${zone}` : ''}${bay ? ` · Bay ${bay}` : ''}${immediateTask !== 'auto' ? ` · ${immediateTask.replace(/_/g, ' ')}` : ''}`,
    };
    callbacks.onOrder(inlineTuneVid, directive);
  };

  const inlineTunePanel = el(
    'div',
    { class: 'cm-inline-tune', attrs: { 'data-role': 'commander-inline-tune' } },
    [
      el('div', { class: 'cm-inline-head' }, [
        tuneTitleEl,
        el('div', { class: 'cm-inline-quick-btns' }, [
          el('button', {
            class: 'btn sm',
            text: 'Pick P0',
            attrs: { type: 'button', 'data-inline-task': 'pick_p0' },
            onClick: () => sendInlineDirective('pick_p0'),
          }),
          el('button', {
            class: 'btn sm',
            text: 'Deliver Cargo',
            attrs: { type: 'button', 'data-inline-task': 'deliver_cargo' },
            onClick: () => sendInlineDirective('deliver_cargo'),
          }),
          el('button', {
            class: 'btn sm',
            text: 'Charge Now',
            attrs: { type: 'button', 'data-inline-task': 'charge_now' },
            onClick: () => sendInlineDirective('charge_now'),
          }),
          el('button', {
            class: 'btn sm',
            text: 'Close',
            attrs: { type: 'button', 'data-action': 'commander-close-inline' },
            onClick: () => {
              inlineTuneVid = null;
              syncInlineTuneForm();
            },
          }),
        ]),
      ]),
      el('div', { class: 'cm-inline-controls' }, [
        tuneStrategySel,
        tuneZoneSel,
        tuneBaySel,
        el('button', {
          class: 'btn primary sm',
          text: 'Apply Order',
          attrs: { type: 'button', 'data-action': 'commander-inline-apply' },
          onClick: () => sendInlineDirective('auto'),
        }),
      ]),
    ],
  );
  inlineTunePanel.hidden = true;

  function syncInlineTuneForm(): void {
    if (!inlineTuneVid) {
      inlineTunePanel.hidden = true;
      return;
    }
    const veh = lastInput.vehicles.find((v) => v.id === inlineTuneVid) ?? null;
    inlineTunePanel.hidden = false;
    setText(tuneTitleEl, `Quick Tune · ${inlineTuneVid}`);
    if (veh) {
      tuneStrategySel.value = veh.strategy;
      tuneZoneSel.value = veh.directive?.focusZones?.[0] ?? veh.directive?.preferredZone ?? '';
      tuneBaySel.value = veh.directive?.focusBays?.[0] ?? veh.directive?.preferredBay ?? '';
    }
  }

  const stripBody = el('div', { class: 'hud cm-strip', attrs: { 'data-role': 'commander-strip' } }, [
    el('div', { class: 'cm-strip-summary' }, [
      el('div', { class: 'cm-strip-head' }, [
        el('span', { class: 'cm-live-pill', text: 'SHIFT COMMANDER' }),
        timerEl,
      ]),
      el('div', { class: 'cm-strip-kpis' }, [
        el('span', { class: 'cm-kpi' }, [el('span', { class: 'cm-kpi-lbl', text: 'Orders/Hr' }), liveOphEl]),
        el('span', { class: 'cm-kpi' }, [el('span', { class: 'cm-kpi-lbl', text: 'On-Time' }), liveOnTimeEl]),
        el('span', { class: 'cm-kpi' }, [el('span', { class: 'cm-kpi-lbl', text: 'Incidents' }), liveIncEl]),
        el('span', { class: 'cm-kpi' }, [el('span', { class: 'cm-kpi-lbl', text: 'Score' }), liveScoreEl]),
      ]),
    ]),
    cardsWrap,
    inlineTunePanel,
  ]);

  stripRoot.hidden = true;
  stripRoot.replaceChildren(stripBody);

  // =========================================================================
  // RENDER HELPERS
  // =========================================================================
  function renderModals(): void {
    const showSetup = localSetupOpen !== null ? localSetupOpen : lastInput.setupOpen;
    const squad = lastInput.squad;
    const showSummary =
      !showSetup &&
      Boolean(squad?.finished) &&
      dismissedFinishedAt !== squad?.runEndsAt;

    if (!showSetup && !showSummary) {
      modalRoot.hidden = true;
      setupCard.hidden = true;
      summaryCard.hidden = true;
      return;
    }

    modalRoot.hidden = false;
    setupCard.hidden = !showSetup;
    summaryCard.hidden = !showSummary;

    if (showSetup) {
      if (lastInput.error) {
        setupErrorEl.hidden = false;
        setText(setupErrorEl, lastInput.error);
      } else {
        setupErrorEl.hidden = true;
        setText(setupErrorEl, '');
      }
    }

    if (showSummary && squad) {
      const vm = buildCommanderSummaryView(squad, lastInput.leaderboardRank);
      setText(summaryRankPill, vm.rankText);
      setText(summaryScoreVal, String(vm.score));
      setText(summaryOphVal, vm.ordersPerHrText);
      setText(summaryOnTimeVal, vm.onTimePctText);
      setText(summaryDelivVal, String(vm.deliveries));
      setText(summaryIncVal, String(vm.incidents));
      setText(summaryBonusEl, vm.bonusLine);
      summaryBonusEl.classList.toggle('good', vm.hasZeroIncidentBonus);
      summaryBonusEl.classList.toggle('bad', vm.incidentPenalty > 0);
    }
  }

  function renderStrip(): void {
    const squad = lastInput.squad;
    if (!squad || !squad.active || squad.finished) {
      stripRoot.hidden = true;
      if (inlineTuneVid) {
        inlineTuneVid = null;
        inlineTunePanel.hidden = true;
      }
      if (squad?.finished) {
        agentDesigner?.clearSquadTarget?.();
      }
      return;
    }

    stripRoot.hidden = false;
    const vm = buildCommanderStripView(squad, lastInput.vehicles, lastInput.nowT);
    setText(timerEl, vm.timerText);
    timerEl.classList.toggle('urgent', vm.urgent);
    setText(liveOphEl, vm.ordersPerHrText);
    setText(liveOnTimeEl, vm.onTimePctText);
    setText(liveIncEl, String(vm.incidents));
    setText(liveScoreEl, String(vm.score));

    for (let i = 0; i < 3; i++) {
      const card = vm.trucks[i]!;
      const node = cardNodes[i]!;
      node.currentVid = card.vid;
      setText(node.slotEl, card.slotLabel);
      setText(node.vidEl, card.vid);
      const meta = card.focusText
        ? `${card.chassisLabel} · ${card.strategy} · ${card.focusText}`
        : `${card.chassisLabel} · ${card.strategy}`;
      setText(node.metaEl, meta);
      node.batFill.style.setProperty('width', `${card.batteryPct}%`);
      node.batFill.className = `cm-bat-fill ${card.batteryTone}`;
      setText(node.batTxt, `${card.batteryPct}%`);
      setText(node.taskEl, card.taskText);
      node.root.setAttribute('data-vid', card.vid);
      node.root.classList.toggle('focused', lastInput.focusedVid === card.vid);
      node.root.classList.toggle('tuning', inlineTuneVid === card.vid);
      node.focusBtn.disabled = !card.online;
      node.tuneBtn.disabled = !card.online;
    }
  }

  return {
    update(input: CommanderHudStateInput) {
      // Clear local override once parent input matches or changes
      if (localSetupOpen !== null && input.setupOpen === localSetupOpen) {
        localSetupOpen = null;
      }
      lastInput = input;
      renderStrip();
      renderModals();
    },

    openSetup(presetId?: string) {
      if (presetId) {
        const found = COMMANDER_PRESETS.find((p) => p.id === presetId);
        if (found) {
          activePresetId = found.id;
          draftTrucks = sanitizeTruckDrafts(found.trucks);
          syncSetupControls();
        }
      }
      localSetupOpen = true;
      renderModals();
    },

    closeSetup() {
      localSetupOpen = false;
      renderModals();
    },

    getDraftTrucks() {
      return sanitizeTruckDrafts(draftTrucks);
    },

    openInlineTune(vid: string) {
      inlineTuneVid = vid;
      syncInlineTuneForm();
    },

    closeInlineTune() {
      inlineTuneVid = null;
      syncInlineTuneForm();
    },

    destroy() {
      modalRoot.replaceChildren();
      stripRoot.replaceChildren();
      modalRoot.hidden = true;
      stripRoot.hidden = true;
    },
  };
}
