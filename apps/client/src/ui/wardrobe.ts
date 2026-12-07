/**
 * Mastery Wardrobe modal (`#wardrobeModal`, hotkey `U` or ☰ → Game → Wardrobe).
 *
 * Fetches real profile cosmetics from `GET /api/profile/cosmetics?clientId=...` (via
 * `actions.refreshCosmetics` / `store.cosmeticsProfile`). Surfaces real errors when offline
 * or unavailable — never fabricates unlocks or lifetime stats.
 *
 * 4 clean tabs (Livery, Hard Hat, Beacon, Horn), live milestone progress bars from
 * `COSMETIC_CATALOG`, and instant equip via `{ type: 'setCosmetics', cosmetics }`.
 */
import {
  COSMETIC_CATALOG,
  DEFAULT_COSMETIC_LOADOUT,
  getCosmeticItem,
  type CosmeticCatalogItem,
  type CosmeticLoadout,
  type CosmeticSlot,
  type PlayerMasteryStats,
  type ProfileCosmeticsResponse,
} from '@warehouse/protocol';
import type { UiCtx, UiModule } from './context.js';
import { button, el, kbd } from './dom.js';
import { createFocusTrap, type TrapContainer } from './focusTrap.js';

export interface WardrobeTabDef {
  id: CosmeticSlot;
  label: string;
}

export const WARDROBE_TABS: readonly WardrobeTabDef[] = [
  { id: 'livery', label: 'Livery' },
  { id: 'hat', label: 'Hard Hat' },
  { id: 'beacon', label: 'Beacon' },
  { id: 'horn', label: 'Horn' },
];

export interface WardrobeItemView {
  id: string;
  slot: CosmeticSlot;
  name: string;
  hex?: string;
  blurb: string;
  unlocked: boolean;
  equipped: boolean;
  current: number;
  target: number;
  pct: number;
  progressText: string;
  milestoneLabel: string;
}

/** Pure view projection for one catalog item against real player mastery stats & unlocks. */
export function cosmeticProgressView(
  item: CosmeticCatalogItem,
  stats: PlayerMasteryStats,
  unlockedIds: readonly string[],
  equippedId: string,
): WardrobeItemView {
  const raw = stats[item.milestone.stat];
  const current = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
  const target = Math.max(0, Math.floor(item.milestone.target));
  const unlocked = unlockedIds.includes(item.id);
  const equipped = unlocked && equippedId === item.id;
  const clamped = target > 0 ? Math.min(current, target) : 1;
  const pct = unlocked || target <= 0 ? 100 : Math.min(100, Math.round((clamped / target) * 100));
  const progressText =
    target <= 0
      ? 'Starter issue'
      : unlocked
        ? `Unlocked · ${item.milestone.label}`
        : `${current.toLocaleString()} / ${target.toLocaleString()} · ${item.milestone.label}`;
  return {
    id: item.id,
    slot: item.slot,
    name: item.name,
    hex: item.hex,
    blurb: item.blurb,
    unlocked,
    equipped,
    current,
    target,
    pct,
    progressText,
    milestoneLabel: item.milestone.label,
  };
}

/** Pure slot filter + projection for the Mastery Wardrobe grid. */
export function wardrobeItemsForSlot(
  slot: CosmeticSlot,
  profile: ProfileCosmeticsResponse,
): WardrobeItemView[] {
  const catalog = profile.catalog.length ? profile.catalog : COSMETIC_CATALOG;
  const unlockedIds = profile.unlocked[slot] ?? [];
  const equippedId = profile.equipped[slot] ?? DEFAULT_COSMETIC_LOADOUT[slot];
  return catalog
    .filter((item) => item.slot === slot)
    .map((item) => cosmeticProgressView(item, profile.stats, unlockedIds, equippedId));
}

/** Summary pills showing the currently equipped item name in each of the 4 slots. */
export function equippedSummary(loadout: CosmeticLoadout): Array<{ slot: CosmeticSlot; label: string; name: string; hex?: string }> {
  return WARDROBE_TABS.map((t) => {
    const id = loadout[t.id] ?? DEFAULT_COSMETIC_LOADOUT[t.id];
    const item = getCosmeticItem(t.id, id);
    return {
      slot: t.id,
      label: t.label,
      name: item?.name ?? id,
      hex: item?.hex,
    };
  });
}

export function mountWardrobeModal(overlay: HTMLElement, ctx: UiCtx): UiModule {
  let activeTab: CosmeticSlot = 'livery';
  let lastRenderKey = '';
  const focusTrap = createFocusTrap(overlay as unknown as TrapContainer<HTMLElement>);
  let closeBtnEl: HTMLElement | null = null;

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) ctx.actions.showWardrobe?.(false);
  });

  function render(): void {
    const { store, actions } = ctx;
    const prof = store.cosmeticsProfile;
    const data = prof.data;
    const equipped: CosmeticLoadout = data?.equipped ?? store.myVehicle()?.cosmetics ?? DEFAULT_COSMETIC_LOADOUT;

    const refreshBtn = button(
      prof.status === 'loading' ? 'Refreshing…' : 'Refresh',
      'ghost small',
      () => actions.refreshCosmetics?.(),
      'Refresh mastery unlocks from server',
    );
    refreshBtn.dataset.role = 'wardrobe-refresh';
    if (prof.status === 'loading') (refreshBtn as HTMLButtonElement).disabled = true;

    const closeBtn = el('button', {
      class: 'x',
      text: '✕',
      title: 'Close Wardrobe (Esc / U)',
      attrs: { type: 'button', 'aria-label': 'Close Wardrobe', 'data-role': 'wardrobe-close' },
      onClick: () => actions.showWardrobe?.(false),
    });
    closeBtnEl = closeBtn;

    const tabsEl = el(
      'div',
      { class: 'seg-tabs wardrobe-tabs', attrs: { role: 'tablist', 'aria-label': 'Cosmetic categories' } },
      WARDROBE_TABS.map((tab) => {
        const selected = activeTab === tab.id;
        return el('button', {
          class: `seg-btn${selected ? ' on' : ''}`,
          text: tab.label,
          attrs: {
            type: 'button',
            role: 'tab',
            'aria-selected': String(selected),
            'data-tab': tab.id,
          },
          onClick: () => {
            if (activeTab !== tab.id) {
              activeTab = tab.id;
              lastRenderKey = '';
              render();
            }
          },
        });
      }),
    );

    const summaryBar = el(
      'div',
      { class: 'wardrobe-loadout', attrs: { 'data-role': 'wardrobe-loadout' } },
      equippedSummary(equipped).map((s) =>
        el('span', { class: 'wardrobe-slot-pill' }, [
          s.hex
            ? el('i', { class: 'wardrobe-dot', style: { background: s.hex }, attrs: { 'aria-hidden': 'true' } })
            : el('span', { class: 'wardrobe-horn-ico', text: '🔊', attrs: { 'aria-hidden': 'true' } }),
          el('span', { class: 'muted', text: `${s.label}:` }),
          el('b', { text: s.name }),
        ]),
      ),
    );

    let bodyEl: HTMLElement;
    if (prof.status === 'error') {
      bodyEl = el(
        'div',
        { class: 'wardrobe-state wardrobe-error', attrs: { role: 'alert', 'data-role': 'wardrobe-error' } },
        [
          el('div', { class: 'wardrobe-state__title', text: 'Could not load mastery profile' }),
          el('div', { class: 'wardrobe-state__msg', text: prof.error ?? 'Profile service unavailable.' }),
          button('Try again', 'primary small', () => actions.refreshCosmetics?.()),
        ],
      );
    } else if (!data) {
      bodyEl = el(
        'div',
        { class: 'wardrobe-state', attrs: { 'data-role': 'wardrobe-loading' } },
        [el('span', { class: 'muted', text: 'Loading mastery unlocks…' })],
      );
    } else {
      const items = wardrobeItemsForSlot(activeTab, data);
      const grid = el(
        'div',
        { class: 'wardrobe-grid', attrs: { role: 'tabpanel', 'data-slot': activeTab } },
        items.map((item) => {
          const actionChildren: HTMLElement[] = [];
          if (item.unlocked && activeTab === 'horn' && typeof actions.previewHorn === 'function') {
            const testBtn = el('button', {
              class: 'btn small',
              text: 'Preview',
              title: `Preview ${item.name} horn (requires Sound FX ON)`,
              attrs: { type: 'button', 'data-action': 'preview-horn', 'data-item': item.id },
              onClick: (ev) => {
                ev.stopPropagation();
                actions.previewHorn?.(item.id);
              },
            });
            actionChildren.push(testBtn);
          }
          const equipBtn = el('button', {
            class: item.equipped ? 'btn small on' : item.unlocked ? 'btn small primary' : 'btn small',
            text: item.equipped ? 'Equipped' : item.unlocked ? 'Equip' : 'Locked',
            attrs: {
              type: 'button',
              'data-action': 'equip-cosmetic',
              'data-slot': item.slot,
              'data-item': item.id,
              'aria-pressed': String(item.equipped),
            },
            onClick: () => {
              if (!item.unlocked || item.equipped) return;
              const nextLoadout: CosmeticLoadout = { ...equipped, [item.slot]: item.id };
              actions.setCosmetics?.(nextLoadout);
            },
          });
          (equipBtn as HTMLButtonElement).disabled = !item.unlocked || item.equipped;
          actionChildren.push(equipBtn);

          return el(
            'article',
            {
              class: `wardrobe-card${item.equipped ? ' equipped' : ''}${item.unlocked ? ' unlocked' : ' locked'}`,
              attrs: { 'data-item-id': item.id },
            },
            [
              el('div', { class: 'wardrobe-card__top' }, [
                el('div', { class: 'wardrobe-card__id' }, [
                  item.hex
                    ? el('span', {
                        class: 'wardrobe-swatch',
                        style: { background: item.hex },
                        attrs: { 'aria-hidden': 'true' },
                      })
                    : el('span', {
                        class: 'wardrobe-swatch wardrobe-swatch--horn',
                        text: '🔊',
                        attrs: { 'aria-hidden': 'true' },
                      }),
                  el('div', { class: 'wardrobe-card__titles' }, [
                    el('h3', { text: item.name }),
                    el('span', { class: 'wardrobe-card__blurb', text: item.blurb }),
                  ]),
                ]),
                el('div', { class: 'wardrobe-card__actions' }, actionChildren),
              ]),
              el('div', { class: 'wardrobe-progress' }, [
                el('div', { class: 'wardrobe-progress__track' }, [
                  el('i', { style: { width: `${item.pct}%` } }),
                ]),
                el('span', { class: 'wardrobe-progress__text num', text: item.progressText }),
              ]),
            ],
          );
        }),
      );
      bodyEl = grid;
    }

    const card = el(
      'div',
      {
        class: 'hud wardrobe-modal',
        attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wardrobeTitle' },
      },
      [
        el('header', { class: 'wardrobe-head' }, [
          el('div', { class: 'wardrobe-head__left' }, [
            el('h2', { text: 'Wardrobe', attrs: { id: 'wardrobeTitle' } }),
            el('span', {
              class: 'muted',
              text: 'Unlock liveries, hard hats, beacons, and horns through live shift mastery.',
            }),
          ]),
          el('div', { class: 'wardrobe-head__right' }, [refreshBtn, closeBtn]),
        ]),
        summaryBar,
        tabsEl,
        bodyEl,
        el('footer', { class: 'wardrobe-foot' }, [
          el('span', { class: 'muted' }, ['Press ', kbd('U'), ' or ', kbd('Esc'), ' to close · Press ', kbd('X'), ' while driving to honk']),
        ]),
      ],
    );
    overlay.replaceChildren(card);
  }

  return {
    update() {
      const open = Boolean(ctx.store.ui.wardrobeOpen);
      if (!open) {
        if (!overlay.hidden) overlay.hidden = true;
        focusTrap.deactivate();
        lastRenderKey = '';
        return;
      }
      if (overlay.hidden) overlay.hidden = false;
      const prof = ctx.store.cosmeticsProfile;
      const key = JSON.stringify([
        activeTab,
        prof.status,
        prof.error,
        prof.updatedAt,
        prof.data?.equipped ?? ctx.store.myVehicle()?.cosmetics ?? null,
      ]);
      if (key !== lastRenderKey) {
        lastRenderKey = key;
        render();
      }
      if (!focusTrap.active) focusTrap.activate(closeBtnEl);
    },
  };
}
