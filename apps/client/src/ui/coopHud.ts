/**
 * Co-Op Shift Quota Waves floating top-center HUD (`mountCoopHud`).
 *
 * Workspace-tight neutral glass bar with three distinct states:
 *   1. Active wave   — `Wave N · 14/18 Pallets · 0:42` + progress bar + active mutator chips
 *   2. Intermission  — 8 s breather with countdown ring + 3 clickable (`1`/`2`/`3`) perk vote cards
 *   3. Wave-over     — compact summary chip with Wave reached, Team Score, and "Start Wave 1"
 *
 * Strictly uses `KeyedView` keyed only on structural phase/option changes and updates live
 * timers, progress bars, vote tallies, and `myVote` highlights in-place via `setText` / CSS
 * custom properties so 10 Hz ticks never clobber clicks.
 */
import {
  getCoopMutator,
  type CoopMutatorId,
  type CoopWaveState,
  type RunMode,
} from '@warehouse/protocol';
import { KeyedView, button, el, kbd, setText } from './dom.js';

/** Default intermission duration (game-min = real seconds) used for the countdown ring fraction. */
export const COOP_INTERMISSION_DURATION_SEC = 8;

/** Seconds after a wave failure that the Co-Op gameover card remains visible to Co-Op players. */
export const COOP_GAMEOVER_TTL_SEC = 15;

export interface CoopVisibilityContext {
  runMode?: RunMode | null;
  inHeatRoom?: boolean;
  commanderActive?: boolean;
}

/**
 * Scope shard-level `coopWave` state to the current player's active mode:
 * - Never intrudes on active Blitz Heat rooms or active Shift Commander runs.
 * - Failed / completed wave banners (`!wave.active`) show ONLY to `runMode === 'coop'` players
 *   and auto-hide after `COOP_GAMEOVER_TTL_SEC` (15 s) so stale cards never linger across modes.
 */
export function filterCoopWaveForPlayer(
  wave: CoopWaveState | null | undefined,
  nowT: number,
  ctx: CoopVisibilityContext = {},
): CoopWaveState | null {
  if (!wave) return null;
  if (ctx.inHeatRoom || ctx.commanderActive) return null;
  if (wave.active) {
    if (ctx.runMode === 'daily' || ctx.runMode === 'heat' || ctx.runMode === 'commander') return null;
    return wave;
  }
  if (ctx.runMode !== 'coop') return null;
  if (wave.failedAt != null && Number.isFinite(nowT) && nowT - wave.failedAt > COOP_GAMEOVER_TTL_SEC) {
    return null;
  }
  return wave;
}

/** Threshold (seconds) below which the active wave clock highlights urgently. */
export const COOP_URGENT_SECONDS = 15;

/** Plain-English 2-word labels shown on active mutator chips. */
export const COOP_MUTATOR_SHORT_LABELS: Record<CoopMutatorId, string> = {
  turbo_chargers: 'Turbo Chargers',
  overclock_conveyors: 'Fast Conveyors',
  double_p0: 'Double P0',
  blackout_2x: 'Blackout 2×',
  express_docks: 'Express Docks',
  extra_fork_reach: 'Long Reach',
};

export type CoopHudPhase = 'hidden' | 'active' | 'intermission' | 'gameover';

export interface CoopHudChipView {
  id: CoopMutatorId;
  label: string;
  blurb: string;
  risk: boolean;
}

export interface CoopHudVoteCardView {
  index: 1 | 2 | 3;
  id: CoopMutatorId;
  name: string;
  shortLabel: string;
  blurb: string;
  risk: boolean;
  votes: number;
  selected: boolean;
}

export interface CoopHudViewModel {
  phase: CoopHudPhase;
  wave: number;
  delivered: number;
  quota: number;
  remainingSec: number;
  clockText: string;
  summaryLine: string;
  progressPct: number;
  urgent: boolean;
  activeChips: CoopHudChipView[];
  intermissionRemainingSec: number;
  intermissionFraction: number;
  voteCards: CoopHudVoteCardView[];
  waveReached: number;
  bestWave: number;
  teamScore: number;
}

export interface CoopHudCallbacks {
  onVote: (mutator: CoopMutatorId) => void;
  onStartCoop: () => void;
  /** Optional predicate returning true when a modal/overlay should block `1`/`2`/`3` hotkeys. */
  isBlocked?: () => boolean;
}

export interface CoopHudKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: unknown;
  preventDefault?: () => void;
}

export interface CoopHudHandle {
  update(wave: CoopWaveState | null | undefined, nowT: number): void;
  handleKeyDown(ev: CoopHudKeyEventLike): boolean;
  destroy(): void;
}

/** Format remaining wave seconds (game-min) as `M:SS` (never negative). */
export function formatWaveClock(remainingMin: number): string {
  const secs = Math.max(0, Math.ceil(Number.isFinite(remainingMin) ? remainingMin : 0));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

/** Determine the visual phase of the Co-Op HUD from `CoopWaveState`. */
export function coopHudPhase(wave: CoopWaveState | null | undefined): CoopHudPhase {
  if (!wave) return 'hidden';
  if (wave.active) {
    return wave.intermissionEndsAt !== null ? 'intermission' : 'active';
  }
  if (wave.failedAt != null || wave.wave > 0) return 'gameover';
  return 'hidden';
}

/** Build a pure, DOM-free view model for the Co-Op HUD at sim time `nowT`. */
export function buildCoopHudViewModel(
  wave: CoopWaveState | null | undefined,
  nowT: number,
): CoopHudViewModel {
  const phase = coopHudPhase(wave);
  if (!wave || phase === 'hidden') {
    return {
      phase: 'hidden',
      wave: 0,
      delivered: 0,
      quota: 0,
      remainingSec: 0,
      clockText: '0:00',
      summaryLine: '',
      progressPct: 0,
      urgent: false,
      activeChips: [],
      intermissionRemainingSec: 0,
      intermissionFraction: 0,
      voteCards: [],
      waveReached: 0,
      bestWave: 0,
      teamScore: 0,
    };
  }

  const safeNow = Number.isFinite(nowT) ? nowT : 0;
  const remainingMin = Math.max(0, wave.waveEndsAt - safeNow);
  const remainingSec = Math.max(0, Math.ceil(remainingMin));
  const clockText = formatWaveClock(remainingMin);
  const quota = Math.max(0, wave.quota);
  const delivered = Math.max(0, wave.delivered);
  const progressPct = quota > 0 ? Math.min(100, Math.round((delivered / quota) * 100)) : 0;
  const summaryLine = `Wave ${wave.wave} · ${delivered}/${quota} Pallets · ${clockText}`;
  const urgent = phase === 'active' && remainingSec <= COOP_URGENT_SECONDS;

  const activeChips: CoopHudChipView[] = wave.activeMutators.map((id) => {
    const meta = getCoopMutator(id);
    return {
      id,
      label: COOP_MUTATOR_SHORT_LABELS[id] ?? meta?.name ?? id,
      blurb: meta?.blurb ?? '',
      risk: meta?.risk ?? false,
    };
  });

  const intermissionRaw =
    wave.intermissionEndsAt !== null ? Math.max(0, wave.intermissionEndsAt - safeNow) : 0;
  const intermissionRemainingSec = Math.max(0, Math.ceil(intermissionRaw));
  const intermissionFraction = Math.max(
    0,
    Math.min(1, intermissionRaw / COOP_INTERMISSION_DURATION_SEC),
  );

  const voteCards: CoopHudVoteCardView[] = wave.voteOptions.slice(0, 3).map((id, i) => {
    const meta = getCoopMutator(id);
    return {
      index: (i + 1) as 1 | 2 | 3,
      id,
      name: meta?.name ?? COOP_MUTATOR_SHORT_LABELS[id] ?? id,
      shortLabel: COOP_MUTATOR_SHORT_LABELS[id] ?? meta?.name ?? id,
      blurb: meta?.blurb ?? '',
      risk: meta?.risk ?? false,
      votes: Math.max(0, Math.floor(wave.voteCounts[id] ?? 0)),
      selected: wave.myVote === id,
    };
  });

  return {
    phase,
    wave: wave.wave,
    delivered,
    quota,
    remainingSec,
    clockText,
    summaryLine,
    progressPct,
    urgent,
    activeChips,
    intermissionRemainingSec,
    intermissionFraction,
    voteCards,
    waveReached: wave.wave,
    bestWave: Math.max(wave.bestWave, 0),
    teamScore: Math.max(0, Math.round(wave.score)),
  };
}

function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const t = target as { tagName?: string; isContentEditable?: boolean };
  if (t.isContentEditable) return true;
  const tag = typeof t.tagName === 'string' ? t.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function setClassIfChanged(node: HTMLElement, nextClass: string): void {
  if (node.className !== nextClass) {
    node.className = nextClass;
  }
}

function setAttrIfChanged(node: HTMLElement, name: string, value: string): void {
  if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

function formatVoteBadge(count: number): string {
  return `${count} ${count === 1 ? 'vote' : 'votes'}`;
}

interface ActiveRefs {
  bar: HTMLElement;
  summary: HTMLElement;
  progressTrack: HTMLElement;
  progressFill: HTMLElement;
}

interface VoteCardRefs {
  id: CoopMutatorId;
  risk: boolean;
  btn: HTMLButtonElement;
  countEl: HTMLElement;
}

interface IntermissionRefs {
  heading: HTMLElement;
  ring: HTMLElement;
  ringText: HTMLElement;
  cards: VoteCardRefs[];
}

interface GameOverRefs {
  waveEl: HTMLElement;
  scoreEl: HTMLElement;
}

/**
 * Mount the Workspace-tight top-center Co-Op Shift Quota HUD inside `container`.
 *
 * Uses `KeyedView` for structural transitions only and patches text, progress width,
 * countdown ring angle, vote tallies, and `myVote` highlights in-place so 10 Hz updates
 * never interrupt clicks.
 */
export function mountCoopHud(
  container: HTMLElement,
  callbacks: CoopHudCallbacks,
): CoopHudHandle {
  const view = new KeyedView(container);
  let currentPhase: CoopHudPhase = 'hidden';
  let currentVoteOptions: CoopMutatorId[] = [];
  let activeRefs: ActiveRefs | null = null;
  let intermissionRefs: IntermissionRefs | null = null;
  let gameOverRefs: GameOverRefs | null = null;

  const initClasses = new Set((container.className || '').split(/\s+/).filter(Boolean));
  initClasses.add('hud');
  initClasses.add('coop-hud');
  setClassIfChanged(container, Array.from(initClasses).join(' '));
  setAttrIfChanged(container, 'role', 'region');
  setAttrIfChanged(container, 'aria-label', 'Co-Op Shift Quota Waves');
  container.hidden = true;

  function update(wave: CoopWaveState | null | undefined, nowT: number): void {
    const vm = buildCoopHudViewModel(wave, nowT);
    currentPhase = vm.phase;
    currentVoteOptions = vm.voteCards.map((c) => c.id);

    if (vm.phase === 'hidden') {
      if (!container.hidden) container.hidden = true;
      setAttrIfChanged(container, 'data-coop-phase', 'hidden');
      view.render('hidden', () => {
        activeRefs = null;
        intermissionRefs = null;
        gameOverRefs = null;
        return [];
      });
      return;
    }

    if (container.hidden) container.hidden = false;
    setAttrIfChanged(container, 'data-coop-phase', vm.phase);

    if (vm.phase === 'active') {
      const structuralKey = `active:${vm.wave}:${vm.activeChips.map((c) => c.id).join(',')}`;
      view.render(structuralKey, () => {
        intermissionRefs = null;
        gameOverRefs = null;

        const summary = el('span', {
          class: 'coop-summary',
          text: vm.summaryLine,
          attrs: { 'data-role': 'coop-summary' },
        });
        const progressFill = el('i', {
          class: 'coop-progress__fill',
          style: { width: `${vm.progressPct}%` },
        });
        const progressTrack = el(
          'div',
          {
            class: 'coop-progress',
            attrs: {
              role: 'progressbar',
              'aria-label': 'Wave pallet quota progress',
              'aria-valuemin': '0',
              'aria-valuemax': String(vm.quota),
              'aria-valuenow': String(vm.delivered),
              'data-role': 'coop-progress',
            },
          },
          [progressFill],
        );

        const chipsRow = vm.activeChips.length
          ? el(
              'div',
              { class: 'coop-chips', attrs: { 'data-role': 'coop-mutators' } },
              vm.activeChips.map((chip) =>
                el('span', {
                  class: `coop-chip${chip.risk ? ' risk' : ''}`,
                  text: chip.label,
                  title: chip.blurb,
                  attrs: { 'data-mutator': chip.id },
                }),
              ),
            )
          : null;

        const bar = el('div', { class: `coop-active${vm.urgent ? ' urgent' : ''}` }, [
          el('div', { class: 'coop-active__head' }, [summary]),
          progressTrack,
          chipsRow,
        ]);

        activeRefs = { bar, summary, progressTrack, progressFill };
        return [bar];
      });

      if (activeRefs) {
        setText(activeRefs.summary, vm.summaryLine);
        setClassIfChanged(activeRefs.bar, `coop-active${vm.urgent ? ' urgent' : ''}`);
        activeRefs.progressFill.style.setProperty('width', `${vm.progressPct}%`);
        setAttrIfChanged(activeRefs.progressTrack, 'aria-valuemax', String(vm.quota));
        setAttrIfChanged(activeRefs.progressTrack, 'aria-valuenow', String(vm.delivered));
      }
      return;
    }

    if (vm.phase === 'intermission') {
      const structuralKey = `intermission:${vm.wave}:${vm.voteCards.map((c) => c.id).join(',')}`;
      view.render(structuralKey, () => {
        activeRefs = null;
        gameOverRefs = null;

        const heading = el('span', {
          class: 'coop-intermission__title',
          text: `Wave ${vm.wave} Cleared · Vote Next Perk`,
          attrs: { 'data-role': 'coop-intermission-title' },
        });
        const ringText = el('span', {
          class: 'coop-ring__text',
          text: `${vm.intermissionRemainingSec}s`,
          attrs: { 'data-role': 'coop-countdown' },
        });
        const ring = el(
          'div',
          {
            class: 'coop-ring',
            style: { '--coop-progress': vm.intermissionFraction.toFixed(3) },
            attrs: {
              'aria-label': `Intermission countdown ${vm.intermissionRemainingSec} seconds`,
              'data-role': 'coop-ring',
            },
          },
          [el('div', { class: 'coop-ring__inner' }, [ringText])],
        );

        const cards: VoteCardRefs[] = [];
        const cardNodes = vm.voteCards.map((card) => {
          const countEl = el('span', {
            class: 'coop-vote-card__count',
            text: formatVoteBadge(card.votes),
            attrs: { 'data-role': 'coop-vote-count', 'data-mutator': card.id },
          });
          const btn = el(
            'button',
            {
              class: `coop-vote-card${card.risk ? ' risk' : ''}${card.selected ? ' selected' : ''}`,
              title: card.blurb,
              attrs: {
                type: 'button',
                'aria-pressed': String(card.selected),
                'data-action': 'coop-vote',
                'data-mutator': card.id,
                'data-key': String(card.index),
              },
              onClick: () => callbacks.onVote(card.id),
            },
            [
              el('div', { class: 'coop-vote-card__top' }, [
                kbd(String(card.index)),
                el('span', { class: 'coop-vote-card__name', text: card.name }),
              ]),
              el('span', { class: 'coop-vote-card__blurb', text: card.blurb }),
              el('div', { class: 'coop-vote-card__foot' }, [
                countEl,
                card.risk
                  ? el('span', { class: 'coop-vote-card__tag', text: 'High Risk' })
                  : null,
              ]),
            ],
          );
          cards.push({ id: card.id, risk: card.risk, btn, countEl });
          return btn;
        });

        intermissionRefs = { heading, ring, ringText, cards };

        return [
          el('div', { class: 'coop-intermission', attrs: { 'data-role': 'coop-intermission' } }, [
            el('div', { class: 'coop-intermission__head' }, [heading, ring]),
            el('div', { class: 'coop-vote-grid' }, cardNodes),
          ]),
        ];
      });

      if (intermissionRefs) {
        setText(intermissionRefs.heading, `Wave ${vm.wave} Cleared · Vote Next Perk`);
        setText(intermissionRefs.ringText, `${vm.intermissionRemainingSec}s`);
        intermissionRefs.ring.style.setProperty(
          '--coop-progress',
          vm.intermissionFraction.toFixed(3),
        );
        setAttrIfChanged(
          intermissionRefs.ring,
          'aria-label',
          `Intermission countdown ${vm.intermissionRemainingSec} seconds`,
        );

        for (const ref of intermissionRefs.cards) {
          const cardVm = vm.voteCards.find((c) => c.id === ref.id);
          if (!cardVm) continue;
          setText(ref.countEl, formatVoteBadge(cardVm.votes));
          setClassIfChanged(
            ref.btn,
            `coop-vote-card${ref.risk ? ' risk' : ''}${cardVm.selected ? ' selected' : ''}`,
          );
          setAttrIfChanged(ref.btn, 'aria-pressed', String(cardVm.selected));
        }
      }
      return;
    }

    // Wave-over summary chip
    view.render('gameover', () => {
      activeRefs = null;
      intermissionRefs = null;

      const waveEl = el('span', {
        class: 'coop-over__stat',
        text: `Wave ${vm.waveReached} Reached`,
        attrs: { 'data-role': 'coop-over-wave' },
      });
      const scoreEl = el('span', {
        class: 'coop-over__score',
        text: `Team Score ${vm.teamScore.toLocaleString()}`,
        attrs: { 'data-role': 'coop-over-score' },
      });
      const startBtn = button(
        'Start Wave 1',
        'btn primary coop-start-btn',
        () => callbacks.onStartCoop(),
        'Start a fresh Co-Op Shift Quota Wave 1 run',
      );
      startBtn.setAttribute('data-action', 'coop-start');

      gameOverRefs = { waveEl, scoreEl };

      return [
        el('div', { class: 'coop-over', attrs: { 'data-role': 'coop-gameover' } }, [
          el('div', { class: 'coop-over__meta' }, [
            el('span', { class: 'coop-over__label', text: 'Shift Complete' }),
            el('div', { class: 'coop-over__stats' }, [waveEl, scoreEl]),
          ]),
          startBtn,
        ]),
      ];
    });

    if (gameOverRefs) {
      setText(gameOverRefs.waveEl, `Wave ${vm.waveReached} Reached`);
      setText(gameOverRefs.scoreEl, `Team Score ${vm.teamScore.toLocaleString()}`);
    }
  }

  function handleKeyDown(ev: CoopHudKeyEventLike): boolean {
    if (currentPhase !== 'intermission' || currentVoteOptions.length === 0) return false;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    if (isEditableTarget(ev.target)) return false;
    if (callbacks.isBlocked?.()) return false;

    const idx = ev.key === '1' ? 0 : ev.key === '2' ? 1 : ev.key === '3' ? 2 : -1;
    if (idx < 0 || idx >= currentVoteOptions.length) return false;

    const mutator = currentVoteOptions[idx]!;
    ev.preventDefault?.();
    callbacks.onVote(mutator);
    return true;
  }

  const onWindowKeyDown = (ev: KeyboardEvent): void => {
    handleKeyDown(ev);
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
  }

  function destroy(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onWindowKeyDown);
    }
    currentPhase = 'hidden';
    currentVoteOptions = [];
    activeRefs = null;
    intermissionRefs = null;
    gameOverRefs = null;
    container.hidden = true;
    view.invalidate();
  }

  return { update, handleKeyDown, destroy };
}
