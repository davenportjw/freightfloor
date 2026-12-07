/**
 * Unified Mode Picker (`mountModePicker`): Workspace-tight 6-mode launcher grid for the
 * main game's intro modal (`help.ts`) and mode drawer / menu (`menu.ts`).
 *
 * Links all 6 Freight Floor modes:
 * 1. 3-Min Blitz
 * 2. Daily Shift
 * 3. Co-Op Waves
 * 4. Blitz Heats
 * 5. Floor Trials (reads real `ff.trials.v1` star & Platinum totals across DEN-1, SLC-2, PHX-3, ABQ-4)
 * 6. Shift Commander
 */
import { BASE_SITE_IDS } from '@warehouse/protocol';
import { weeklyFeaturedTrialFor } from '@warehouse/sim';
import {
  summarizeTrialProgress,
  type TrialProgressSummary,
} from '../trials/progress.js';
import { el, KeyedView, type Child } from './dom.js';
import type { StorageLike } from './panel.js';

export type GameModeId = 'blitz' | 'daily' | 'coop' | 'heat' | 'trials' | 'commander';
export type ModePickerVariant = 'grid' | 'compact';

export interface ModeCardSpec {
  id: GameModeId;
  title: string;
  meta: string;
  blurb: string;
  accent: string;
}

export const GAME_MODE_CATALOG: readonly ModeCardSpec[] = [
  {
    id: 'blitz',
    title: '3-Min Blitz',
    meta: 'Solo · 3 min',
    blurb: 'Three-minute solo sprint for top floor score.',
    accent: 'blitz',
  },
  {
    id: 'daily',
    title: 'Daily Shift',
    meta: 'Daily · Ghosts',
    blurb: 'Same seeded shift and live ghost rivals for everyone today.',
    accent: 'daily',
  },
  {
    id: 'coop',
    title: 'Co-Op Waves',
    meta: 'Co-Op · Quotas',
    blurb: 'Team delivery quotas with between-wave perk votes.',
    accent: 'coop',
  },
  {
    id: 'heat',
    title: 'Blitz Heats',
    meta: '2–8 Players',
    blurb: 'Synced 3-minute multiplayer heats and friend rooms.',
    accent: 'heat',
  },
  {
    id: 'trials',
    title: 'Floor Trials',
    meta: '36 Levels · 4 Sites',
    blurb: 'Precision forklift puzzles, Platinum medals, and share codes.',
    accent: 'trials',
  },
  {
    id: 'commander',
    title: 'Shift Commander',
    meta: '3-Truck AI Squad',
    blurb: 'Dispatch a 3-truck AI squad with live strategies and zones.',
    accent: 'commander',
  },
] as const;

export interface ModePickerOptions {
  /** Called whenever a mode card is clicked. */
  onSelectMode?: (mode: GameModeId) => void;
  /** Currently active mode (highlighted cleanly on the grid). */
  activeMode?: GameModeId | null;
  /** Layout density: `'grid'` (3×2 intro card) or `'compact'` (single-column drawer). */
  variant?: ModePickerVariant;
  /** Storage to read real Floor Trials stars & platinum totals from (defaults to browser localStorage). */
  storage?: StorageLike | null;
  /** Href for the Floor Trials anchor card (defaults to `'/trials.html'`). */
  trialsHref?: string;
  /** Optional Weekly Featured Trial label override; defaults to `weeklyFeaturedTrialFor(nowMs)`. */
  weeklyLabel?: string;
  /** Optional clock override (ms) for deterministic weekly label computation. */
  nowMs?: number;
}

export interface ModePickerHandle {
  update(patch?: Partial<Pick<ModePickerOptions, 'activeMode' | 'variant' | 'weeklyLabel' | 'nowMs'>>): void;
  destroy(): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Reads real Floor Trials earned stars & platinum counts across all 4 built-in regional packs. */
export function readTrialsModeStats(storage?: StorageLike | null): TrialProgressSummary {
  return summarizeTrialProgress(storage !== undefined ? storage : defaultStorage());
}

function packShortCode(siteId: string): string {
  return siteId.split('-')[0]?.toUpperCase() ?? siteId.toUpperCase();
}

function buildTrialsProgressMeta(stats: TrialProgressSummary, weeklyLabel: string): Child[] {
  const starChip = el('span', {
    class: 'mode-card__stat',
    text: `${stats.earnedStars} / ${stats.totalStars} ★`,
    attrs: { 'data-role': 'trials-stars' },
  });
  const platChip =
    stats.platinumCount > 0
      ? el('span', {
          class: 'mode-card__stat mode-card__stat--platinum',
          text: `${stats.platinumCount} ◆ Platinum`,
          attrs: { 'data-role': 'trials-platinum' },
        })
      : null;

  const packLine = BASE_SITE_IDS.map((siteId) => {
    const p = stats.byPack[siteId];
    return `${packShortCode(siteId)} ${p.earnedStars}/${p.totalStars}`;
  }).join(' · ');

  return [
    el('div', { class: 'mode-card__stats' }, [starChip, platChip]),
    el('div', {
      class: 'mode-card__packs',
      text: packLine,
      attrs: { 'data-role': 'trials-packs' },
    }),
    el('div', {
      class: 'mode-card__weekly',
      text: `Weekly · ${weeklyLabel}`,
      attrs: { 'data-role': 'trials-weekly' },
    }),
  ];
}

/**
 * Mounts the Unified 6-Mode Picker into `container` and returns an `{ update, destroy }` handle.
 * Uses `KeyedView` so frequent HUD/menu refreshes never replace live interactive cards.
 */
export function mountModePicker(container: HTMLElement, opts: ModePickerOptions = {}): ModePickerHandle {
  let state = {
    activeMode: opts.activeMode ?? null,
    variant: opts.variant ?? ('grid' as ModePickerVariant),
    weeklyLabel: opts.weeklyLabel,
    nowMs: opts.nowMs,
  };
  const storage = opts.storage !== undefined ? opts.storage : defaultStorage();
  const trialsHref = opts.trialsHref ?? '/trials.html';
  const view = new KeyedView(container);

  const render = (): void => {
    const stats = summarizeTrialProgress(storage);
    const weekly = state.weeklyLabel ?? weeklyFeaturedTrialFor(state.nowMs).label;
    const renderKey = JSON.stringify({
      activeMode: state.activeMode,
      variant: state.variant,
      trialsHref,
      weekly,
      earnedStars: stats.earnedStars,
      platinumCount: stats.platinumCount,
      byPack: BASE_SITE_IDS.map((s) => [stats.byPack[s].earnedStars, stats.byPack[s].platinumCount]),
    });

    view.render(renderKey, () => [
      el(
        'div',
        {
          class: `mode-picker mode-picker--${state.variant}`,
          attrs: { role: 'group', 'aria-label': 'Game modes', 'data-variant': state.variant },
        },
        GAME_MODE_CATALOG.map((mode) => {
          const active = state.activeMode === mode.id;
          const header = el('div', { class: 'mode-card__head' }, [
            el('span', { class: 'mode-card__title', text: mode.title }),
            el('span', { class: 'mode-card__meta', text: mode.meta }),
          ]);
          const body = el('p', { class: 'mode-card__blurb', text: mode.blurb });
          const extras: Child[] = mode.id === 'trials' ? buildTrialsProgressMeta(stats, weekly) : [];
          const cls = `mode-card mode-card--${mode.accent}${active ? ' is-active' : ''}`;

          if (mode.id === 'trials') {
            return el(
              'a',
              {
                class: cls,
                attrs: {
                  href: trialsHref,
                  'data-mode': mode.id,
                  'aria-current': active ? 'page' : 'false',
                },
                onClick: () => opts.onSelectMode?.('trials'),
              },
              [header, body, ...extras],
            );
          }

          return el(
            'button',
            {
              class: cls,
              attrs: {
                type: 'button',
                'data-mode': mode.id,
                'aria-pressed': String(active),
              },
              onClick: () => opts.onSelectMode?.(mode.id),
            },
            [header, body, ...extras],
          );
        }),
      ),
    ]);
  };

  render();

  return {
    update(patch) {
      if (patch) {
        if ('activeMode' in patch) state.activeMode = patch.activeMode ?? null;
        if (patch.variant) state.variant = patch.variant;
        if ('weeklyLabel' in patch) state.weeklyLabel = patch.weeklyLabel;
        if ('nowMs' in patch) state.nowMs = patch.nowMs;
      }
      render();
    },
    destroy() {
      view.invalidate();
      container.replaceChildren();
    },
  };
}
