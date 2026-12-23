/**
 * ☰ menu (`#menuBtn` → `#menu`, left:12 top:70) and its flyouts (`#flyout`, same anchor, beside it).
 *
 *   Floor   — Team Standings (B) · Fleet · Drivers (online count) · Value created · Network
 *   View    — Layers ▸ · Day history (H) · HUD Full / Minimal (V)
 *   Co-Pilot— Tune Co-Pilot (G)
 *   Game    — Settings · Leaderboard & awards (L) · How to play (?) · What's new
 *
 * Team Standings has its own flyout element (`#standFly`, ui/teamStandings.ts). The other flyouts
 * reuse the existing panel modules (fleet, presence, value chart, network) mounted into sections
 * of `#flyout`, forced open, with their panel headers hidden by CSS.
 */
import type { RenderLayers } from '../renderer.js';
import { dailyGhostModeLabel } from '../render/ghost.js';
import { browserStorage, hasUnseenChanges } from '../changelog.js';
import type { UiCtx, UiModule } from './context.js';
import type { CameraViewMode, FlyoutId, HudStyle } from './types.js';
import { el, kbd, KeyedView, setText } from './dom.js';
import { mountFleet } from './fleet.js';
import { mountModePicker, type GameModeId } from './modePicker.js';
import { mountNetwork } from './network.js';
import type { PanelHandle } from './panel.js';
import { mountPresence, presenceView } from './presence.js';
import { mountValueChart } from './valueChart.js';

interface MenuItem {
  label: string;
  key?: string;
  /** Right-hand detail (live count, current state). */
  detail?: string;
  active?: boolean;
  attrs?: Record<string, string>;
  title?: string;
  onClick: () => void;
}

export const FLYOUT_TITLES: Record<FlyoutId, string> = {
  board: 'Team Standings',
  fleet: 'Fleet',
  drivers: 'Drivers',
  value: 'Value created',
  network: 'Network',
  layers: 'Layers',
  settings: 'Settings',
  modes: 'Game Modes',
};

export function mountMenu(menuBtn: HTMLElement, root: HTMLElement, ctx: UiCtx): UiModule {
  const view = new KeyedView(root);
  menuBtn.addEventListener('click', () => ctx.actions.setOverlay(ctx.store.ui.overlay === 'menu' ? null : 'menu'));
  return {
    update() {
      const { store, actions } = ctx;
      const open = store.activeOverlay() === 'menu';
      root.hidden = !open;
      menuBtn.classList.toggle('on', open || store.ui.flyout !== null);
      menuBtn.setAttribute('aria-expanded', String(open));
      if (!open) {
        view.invalidate();
        return;
      }
      const pres = presenceView(store);
      const floor = store.hudMode() === 'floor';
      const fly = store.ui.flyout;
      const groups: Array<[string, MenuItem[]]> = [
        [
          'Floor',
          [
            {
              label: 'Team Standings',
              key: 'B',
              active: fly === 'board',
              attrs: { 'data-flyout': 'board' },
              onClick: () => actions.setFlyout('board'),
            },
            { label: 'Fleet', active: fly === 'fleet', attrs: { 'data-flyout': 'fleet' }, onClick: () => actions.setFlyout('fleet') },
            {
              label: 'Drivers',
              detail: store.welcomed ? pres.capText.replace(' drivers', ' online') : '—',
              active: fly === 'drivers',
              attrs: { 'data-flyout': 'drivers' },
              onClick: () => actions.setFlyout('drivers'),
            },
            { label: 'Value created', active: fly === 'value', attrs: { 'data-flyout': 'value' }, onClick: () => actions.setFlyout('value') },
            { label: 'Network', active: fly === 'network', attrs: { 'data-flyout': 'network' }, onClick: () => actions.setFlyout('network') },
          ],
        ],
        [
          'View',
          [
            { label: 'Layers ▸', active: fly === 'layers', attrs: { 'data-flyout': 'layers' }, onClick: () => actions.setFlyout('layers') },
            {
              label: 'Day history',
              key: 'H',
              active: store.ui.drawerOpen,
              onClick: () => {
                actions.setOverlay(null);
                actions.setDrawer(!store.ui.drawerOpen);
              },
            },
            {
              label: 'HUD',
              key: 'V',
              detail: store.ui.hudMinimal
                ? 'Minimal'
                : (typeof store.hudStyle === 'function' ? store.hudStyle() : (store.ui?.hudStyle ?? 'arcade')) === 'dispatch'
                  ? 'Dispatch'
                  : 'Arcade',
              attrs: { 'data-role': 'hud-minimal-toggle' },
              title: floor
                ? 'Arcade / Minimal / Dispatch applies to the driving HUD'
                : 'Cycle driving HUD: Arcade (clean windshield) · Minimal · Dispatch (full telemetry)',
              onClick: () => actions.toggleMinimal(),
            },
            {
              label: 'Drive camera',
              key: 'R',
              detail:
                (typeof store.driveCameraMode === 'function'
                  ? store.driveCameraMode()
                  : (store.ui?.driveCameraMode ?? 'fixed')) === 'headingUp'
                  ? 'Forklift up'
                  : 'Fixed floor',
              active:
                (typeof store.driveCameraMode === 'function'
                  ? store.driveCameraMode()
                  : (store.ui?.driveCameraMode ?? 'fixed')) === 'headingUp',
              attrs: { 'data-role': 'menu-drive-camera-toggle', 'data-act': 'toggle-drive-camera' },
              title: 'Switch between driving with a fixed floor aspect or rotating the floor so the forklift always drives up',
              onClick: () => {
                if (typeof actions.toggleDriveCamera === 'function') actions.toggleDriveCamera();
                else if (typeof store.toggleDriveCameraMode === 'function') store.toggleDriveCameraMode();
              },
            },
            {
              label: 'Chase Cam',
              key: 'K',
              detail: store.isChaseViewPref?.() ? '3rd person' : 'Off',
              active: Boolean(store.isChaseViewPref?.()),
              attrs: { 'data-role': 'menu-chase-view-toggle', 'data-act': 'toggle-chase-view' },
              title: 'Follow behind your forklift in 3rd-person Chase Cam while driving (K).',
              onClick: () => {
                if (typeof actions.toggleChaseView === 'function') actions.toggleChaseView();
                else store.toggleChaseView?.();
              },
            },
            {
              label: 'Cab View',
              key: 'P',
              detail: store.isCabViewPref() ? 'First person' : 'Off',
              active: store.isCabViewPref(),
              attrs: { 'data-role': 'menu-cab-view-toggle', 'data-act': 'toggle-cab-view' },
              title: 'Drive from the forklift seat (first person). Turns Lift Mode on while you are in the cab.',
              onClick: () => actions.toggleCabView?.(),
            },
            {
              label: 'Daily Ghost',
              key: 'O',
              detail: dailyGhostModeLabel(store.ui.dailyGhostMode ?? 'leader'),
              active: (store.ui.dailyGhostMode ?? 'leader') !== 'off',
              attrs: { 'data-role': 'menu-daily-ghost-toggle', 'data-act': 'cycle-daily-ghost' },
              title: 'Cycle Daily Shift ghosts: #1 · My Best · Off (O)',
              onClick: () => {
                if (typeof actions.cycleDailyGhostMode === 'function') actions.cycleDailyGhostMode();
                else store.cycleDailyGhostMode?.();
              },
            },
          ],
        ],
        [
          'Co-Pilot',
          [
            {
              label: 'Tune Co-Pilot',
              key: 'G',
              active: store.ui.agentDesignerOpen,
              attrs: { 'data-role': 'agent-designer-btn' },
              title: 'Co-Pilot & Agent Designer: persona, zones and tactics',
              onClick: () => {
                actions.setOverlay(null);
                actions.showAgentDesigner(true);
              },
            },
          ],
        ],
        [
          'Game',
          [
            {
              label: 'Modes ▸',
              active: fly === 'modes',
              attrs: { 'data-flyout': 'modes', 'data-action': 'open-modes' },
              title: 'Switch between 3-Min Blitz, Daily Shift, Co-Op Waves, Blitz Heats, Floor Trials, and Shift Commander',
              onClick: () => actions.setFlyout('modes'),
            },
            {
              label: 'Wardrobe',
              key: 'U',
              active: Boolean(store.ui.wardrobeOpen),
              attrs: { 'data-role': 'wardrobe-btn' },
              title: 'Mastery Wardrobe: equip unlocked liveries, hard hats, beacons, and horns (U)',
              onClick: () => {
                actions.setOverlay(null);
                actions.showWardrobe?.(true);
              },
            },
            { label: 'Settings', active: fly === 'settings', attrs: { 'data-flyout': 'settings' }, onClick: () => actions.setFlyout('settings') },
            {
              label: 'Leaderboard & awards',
              key: 'L',
              onClick: () => {
                actions.setOverlay(null);
                actions.showLeaderboardModal(true, 'all');
              },
            },
            {
              label: 'How to play',
              key: '?',
              attrs: { 'data-action': 'open-intro' },
              onClick: () => {
                actions.setOverlay(null);
                actions.showHelp(true);
              },
            },
            {
              label: "What's new",
              detail: hasUnseenChanges(browserStorage()) ? 'NEW' : undefined,
              attrs: { 'data-action': 'open-whats-new' },
              title: 'Recent features, upgrades and fixes',
              onClick: () => {
                actions.setOverlay(null);
                actions.showHelp(true, 'whatsnew');
              },
            },
          ],
        ],
      ];
      const key = JSON.stringify(groups.map(([g, items]) => [g, items.map((i) => [i.label, i.detail, i.active])]));
      view.render(key, () => [
        ...groups.map(([title, items]) =>
          el('div', { class: 'menu-group' }, [
            el('div', { class: 'sub', text: title }),
            ...items.map((i) =>
              el(
                'button',
                {
                  class: `menu-item${i.active ? ' on' : ''}`,
                  title: i.title,
                  attrs: { type: 'button', ...(i.attrs ?? {}) },
                  onClick: i.onClick,
                },
                [el('span', { class: 'grow', text: i.label }), i.detail ? el('span', { class: 'muted num', text: i.detail }) : null, i.key ? kbd(i.key) : null],
              ),
            ),
          ]),
        ),
        el('div', { class: 'menu-group' }, [
          el(
            'a',
            {
              class: 'menu-item menu-trials-link',
              title: 'Solo stacking challenges with 3-star par times',
              attrs: { href: '/trials.html' },
            },
            [el('span', { class: 'grow', text: 'Floor Trials' }), el('span', { class: 'muted', text: '★' })],
          ),
        ]),
        el('div', { class: 'menu-group menu-credits' }, [
          el(
            'a',
            {
              class: 'menu-item menu-powered-link',
              title: 'Visit Davenporter (davenporter.com)',
              attrs: {
                href: 'https://davenporter.com',
                target: '_blank',
                rel: 'noopener noreferrer',
                'aria-label': 'Powered by Davenporter',
              },
            },
            [el('span', { class: 'grow' }, ['Powered by ', el('strong', { text: 'Davenporter' })]), el('span', { class: 'muted', text: '↗' })],
          ),
        ]),
      ]);
    },
  };
}

const LAYER_ROWS: Array<[keyof RenderLayers, string, string]> = [
  ['routes', 'Routes', 'Planned paths of every vehicle'],
  ['traffic', 'Traffic heat', 'Congestion heat map (streamed from the site while on)'],
  ['labels', 'Labels', 'Vehicle ids, bays and zone names'],
  ['ghost', 'Ghost planner', 'Dashed planner path to your highlighted order'],
];

/** Flyouts other than Team Standings, hosted in `#flyout`. Returns the panels for resize handling. */
export function mountFlyouts(root: HTMLElement, ctx: UiCtx): UiModule & { panels: PanelHandle[] } {
  const sections = new Map<FlyoutId, HTMLElement>();
  const title = el('h3');
  const close = el('button', { class: 'x', text: '✕', title: 'Close (Esc)', attrs: { type: 'button', 'aria-label': 'Close' } });
  close.addEventListener('click', () => ctx.actions.setFlyout(null));
  root.append(el('div', { class: 'fly-head' }, [title, close]));
  for (const id of ['fleet', 'drivers', 'value', 'network', 'layers', 'settings', 'modes'] as FlyoutId[]) {
    const s = el('div', { class: `fly-section fly-${id}`, attrs: { 'data-flyout-section': id } });
    s.hidden = true;
    sections.set(id, s);
    root.append(s);
  }
  const fleet = mountFleet(sections.get('fleet')!, ctx);
  const presence = mountPresence(sections.get('drivers')!, ctx);
  const value = mountValueChart(sections.get('value')!, ctx);
  const network = mountNetwork(sections.get('network')!, ctx);
  const resolveMenuMode = (): GameModeId => {
    const rm = ctx.store.ui.runMode;
    if (rm === 'daily' || rm === 'coop' || rm === 'heat' || rm === 'commander') return rm;
    return 'blitz';
  };
  const modesPicker = mountModePicker(sections.get('modes')!, {
    variant: 'compact',
    activeMode: resolveMenuMode(),
    weeklyLabel: ctx.store.weeklyTrial?.label,
    onSelectMode: (mode) => ctx.actions.selectGameMode?.(mode),
  });
  const panels = [fleet.panel, value.panel, network.panel];
  for (const p of panels) p.setState('open', false);

  // Layers
  const layersView = new KeyedView(sections.get('layers')!);
  // Settings: camera + experimental gameplay.
  const getCamMode = () =>
    typeof ctx.store.driveCameraMode === 'function'
      ? ctx.store.driveCameraMode()
      : (ctx.store.ui?.driveCameraMode ?? 'fixed');
  const driveCamBtn = el('button', {
    class: 'btn',
    text: `Drive Camera: ${getCamMode() === 'headingUp' ? 'Forklift Up (Rotate Floor)' : 'Fixed Floor'}`,
    title: 'Choose whether the freight floor stays locked in its fixed isometric aspect or rotates so your forklift always drives up (R)',
    attrs: {
      type: 'button',
      'data-act': 'toggle-drive-camera',
      'data-role': 'settings-drive-camera-toggle',
      'aria-pressed': getCamMode() === 'headingUp' ? 'true' : 'false',
    },
    onClick: () => {
      if (typeof ctx.actions.toggleDriveCamera === 'function') ctx.actions.toggleDriveCamera();
      else if (typeof ctx.store.toggleDriveCameraMode === 'function') ctx.store.toggleDriveCameraMode();
    },
  });
  const getViewMode = (): CameraViewMode =>
    typeof ctx.store.cameraViewMode === 'function'
      ? ctx.store.cameraViewMode()
      : (ctx.store.ui?.cameraViewMode ?? (ctx.store.isCabViewPref() ? 'cab' : 'iso'));
  const setViewMode = (mode: CameraViewMode): void => {
    if (typeof ctx.actions.setCameraViewMode === 'function') ctx.actions.setCameraViewMode(mode);
    else if (typeof ctx.store.setCameraViewMode === 'function') ctx.store.setCameraViewMode(mode);
  };
  const viewModeBtns: Record<CameraViewMode, HTMLButtonElement> = {
    iso: el('button', {
      class: `seg-btn${getViewMode() === 'iso' ? ' on' : ''}`,
      text: 'Iso',
      title: 'Isometric overview camera',
      attrs: { type: 'button', 'data-view-mode': 'iso', 'aria-pressed': String(getViewMode() === 'iso') },
      onClick: () => setViewMode('iso'),
    }) as HTMLButtonElement,
    chase: el('button', {
      class: `seg-btn${getViewMode() === 'chase' ? ' on' : ''}`,
      text: 'Chase',
      title: '3rd-person Chase Cam behind your forklift while driving (K)',
      attrs: {
        type: 'button',
        'data-view-mode': 'chase',
        'data-role': 'settings-chase-view-toggle',
        'aria-pressed': String(getViewMode() === 'chase'),
      },
      onClick: () => setViewMode('chase'),
    }) as HTMLButtonElement,
    cab: el('button', {
      class: `seg-btn${getViewMode() === 'cab' ? ' on' : ''}`,
      text: 'Cab',
      title: 'First-person camera from the forklift seat while driving (P). Lift Mode is on while you are in the cab.',
      attrs: {
        type: 'button',
        'data-view-mode': 'cab',
        'data-act': 'toggle-cab-view',
        'data-role': 'settings-cab-view-toggle',
        'aria-pressed': String(getViewMode() === 'cab'),
      },
      onClick: () => setViewMode('cab'),
    }) as HTMLButtonElement,
  };
  const viewModeRow = el(
    'div',
    { class: 'seg-tabs', attrs: { role: 'group', 'aria-label': 'Camera view', 'data-role': 'settings-camera-view' } },
    [viewModeBtns.iso, viewModeBtns.chase, viewModeBtns.cab],
  );
  const getArcadeIsoSteer = (): boolean =>
    typeof ctx.store.isArcadeIsoSteerEnabled === 'function'
      ? ctx.store.isArcadeIsoSteerEnabled()
      : (ctx.store.ui?.arcadeIsoSteer ?? false);
  const arcadeIsoBtn = el('button', {
    class: `btn${getArcadeIsoSteer() ? ' active' : ''}`,
    text: `Arcade Iso Steering: ${getArcadeIsoSteer() ? 'ON' : 'OFF'}`,
    title: 'In Fixed-Floor Iso, WASD / arrows steer directly toward the screen direction you press. Chase, Cab, and Forklift Up always use classic car steering.',
    attrs: {
      type: 'button',
      'data-act': 'toggle-arcade-iso-steer',
      'data-role': 'settings-arcade-iso-steer-toggle',
      'aria-pressed': getArcadeIsoSteer() ? 'true' : 'false',
    },
    onClick: () => {
      const next = !getArcadeIsoSteer();
      ctx.store.setArcadeIsoSteer?.(next);
    },
  });
  const getHudStyle = (): HudStyle =>
    typeof ctx.store.hudStyle === 'function' ? ctx.store.hudStyle() : (ctx.store.ui?.hudStyle ?? 'arcade');
  const setHudStyle = (style: HudStyle): void => {
    if (ctx.store.ui.hudMinimal) {
      if (typeof ctx.store.setHudMinimal === 'function') ctx.store.setHudMinimal(false);
      else ctx.store.ui.hudMinimal = false;
    }
    ctx.store.setHudStyle?.(style);
  };
  const hudStyleBtns: Record<HudStyle, HTMLButtonElement> = {
    arcade: el('button', {
      class: `seg-btn${getHudStyle() === 'arcade' ? ' on' : ''}`,
      text: 'Arcade',
      title: 'Uncluttered Arcade HUD: sleek top capsule + 1-line objective + bottom-left order chip',
      attrs: {
        type: 'button',
        'data-hud-style': 'arcade',
        'data-role': 'settings-hud-arcade',
        'aria-pressed': String(getHudStyle() === 'arcade'),
      },
      onClick: () => setHudStyle('arcade'),
    }) as HTMLButtonElement,
    dispatch: el('button', {
      class: `seg-btn${getHudStyle() === 'dispatch' ? ' on' : ''}`,
      text: 'Dispatch',
      title: 'Full Dispatch HUD: expanded order options, Co-Pilot reasoning, and live Gemini rival telemetry',
      attrs: {
        type: 'button',
        'data-hud-style': 'dispatch',
        'data-role': 'settings-hud-dispatch',
        'aria-pressed': String(getHudStyle() === 'dispatch'),
      },
      onClick: () => setHudStyle('dispatch'),
    }) as HTMLButtonElement,
  };
  const hudStyleRow = el(
    'div',
    { class: 'seg-tabs', attrs: { role: 'group', 'aria-label': 'HUD style', 'data-role': 'settings-hud-style' } },
    [hudStyleBtns.arcade, hudStyleBtns.dispatch],
  );
  const rackLiftBtn = el('button', {
    class: 'btn',
    text: `Rack Lift Minigame: ${ctx.store.isRackLiftEnabled() ? 'ON' : 'OFF'}`,
    title: '3D vertical rack shelf lifting: hold E to raise forks to L1 / L2 / L3 and release in the sweet spot for +$5',
    attrs: {
      type: 'button',
      'data-act': 'toggle-rack-lift',
      'aria-pressed': ctx.store.isRackLiftEnabled() ? 'true' : 'false',
    },
    onClick: () => ctx.store.setRackLiftMinigame(!ctx.store.isRackLiftEnabled()),
  });
  const dispatchBtn = el('button', {
    class: 'btn',
    text: `Dispatcher's Call: ${ctx.store.ui.dispatchersCall ? 'ON' : 'OFF'}`,
    title: "Once per Blitz run Gemini spots a floor situation; pick a dispatch in 8 s and compare with Gemini's call",
    attrs: {
      type: 'button',
      'data-act': 'toggle-dispatchers-call',
      'aria-pressed': ctx.store.ui.dispatchersCall ? 'true' : 'false',
    },
    onClick: () => ctx.actions.setDispatchersCallPref(!ctx.store.ui.dispatchersCall),
  });
  const getShiftLighting = () =>
    typeof ctx.store.isShiftLightingEnabled === 'function'
      ? ctx.store.isShiftLightingEnabled()
      : (ctx.store.ui?.shiftLighting ?? true);
  const getVisualFx = () =>
    typeof ctx.store.isVisualFxEnabled === 'function'
      ? ctx.store.isVisualFxEnabled()
      : (ctx.store.ui?.visualFx ?? true);
  const getPostFx = () =>
    typeof ctx.store.isPostFxEnabled === 'function'
      ? ctx.store.isPostFxEnabled()
      : (ctx.store.ui?.postFx ?? true);
  const getGraphicsQuality = () =>
    typeof ctx.store.graphicsQuality === 'function'
      ? ctx.store.graphicsQuality()
      : (ctx.store.ui?.graphicsQuality ?? 'high');
  const setGraphicsQuality = (quality: 'low' | 'medium' | 'high' | 'ultra') => {
    if (typeof ctx.actions.setGraphicsQuality === 'function') ctx.actions.setGraphicsQuality(quality);
    else if (typeof ctx.store.setGraphicsQuality === 'function') ctx.store.setGraphicsQuality(quality);
  };
  const qualityMeta: ReadonlyArray<['low' | 'medium' | 'high' | 'ultra', string, string]> = [
    ['low', 'Low', 'Direct AgX rendering without post-FX, reflections, or weather'],
    ['medium', 'Med', 'Bloom & filmic grading with sculpted vehicles and exterior yard'],
    ['high', 'High', 'Full GTAO, wet floor reflections, bridge cranes, and weather (default)'],
    ['ultra', 'Ultra', 'High-res wet reflections, 16-sample GTAO, and FXAA anti-aliasing'],
  ];
  const qualityBtns = Object.fromEntries(
    qualityMeta.map(([q, label, title]) => [
      q,
      el('button', {
        class: `seg-btn${getGraphicsQuality() === q ? ' on' : ''}`,
        text: label,
        title,
        attrs: {
          type: 'button',
          'data-gfx-quality': q,
          'data-role': `settings-gfx-quality-${q}`,
          'aria-pressed': String(getGraphicsQuality() === q),
        },
        onClick: () => setGraphicsQuality(q),
      }) as HTMLButtonElement,
    ]),
  ) as Record<'low' | 'medium' | 'high' | 'ultra', HTMLButtonElement>;
  const qualityRow = el(
    'div',
    { class: 'seg-tabs', attrs: { role: 'group', 'aria-label': 'Graphics quality', 'data-role': 'settings-gfx-quality' } },
    [qualityBtns.low, qualityBtns.medium, qualityBtns.high, qualityBtns.ultra],
  );
  const getSoundEnabled = () =>
    typeof ctx.store.isSoundEnabled === 'function'
      ? ctx.store.isSoundEnabled()
      : (ctx.store.ui?.soundEnabled ?? false);
  const getSoundVolumePct = () => {
    const raw =
      typeof ctx.store.soundVolume === 'function'
        ? ctx.store.soundVolume()
        : (ctx.store.ui?.soundVolume ?? 0.45);
    return Math.round(Math.min(1, Math.max(0, raw)) * 100);
  };
  const shiftLightingBtn = el('button', {
    class: 'btn',
    text: `Shift Lighting: ${getShiftLighting() ? 'ON' : 'OFF'}`,
    title: 'Subtle architectural shift lighting across morning, midday, and evening shifts',
    attrs: {
      type: 'button',
      'data-act': 'toggle-shift-lighting',
      'aria-pressed': getShiftLighting() ? 'true' : 'false',
    },
    onClick: () => {
      const next = !getShiftLighting();
      if (typeof ctx.actions.setShiftLighting === 'function') ctx.actions.setShiftLighting(next);
      else if (typeof ctx.store.setShiftLighting === 'function') ctx.store.setShiftLighting(next);
    },
  });
  const visualFxBtn = el('button', {
    class: 'btn',
    text: `Particles & Lean: ${getVisualFx() ? 'ON' : 'OFF'}`,
    title: 'Tire skid marks, delivery bursts, and subtle cargo lean while driving',
    attrs: {
      type: 'button',
      'data-act': 'toggle-visual-fx',
      'aria-pressed': getVisualFx() ? 'true' : 'false',
    },
    onClick: () => {
      const next = !getVisualFx();
      if (typeof ctx.actions.setVisualFx === 'function') ctx.actions.setVisualFx(next);
      else if (typeof ctx.store.setVisualFx === 'function') ctx.store.setVisualFx(next);
    },
  });
  const postFxBtn = el('button', {
    class: 'btn',
    text: `Bloom & Post-FX: ${getPostFx() ? 'ON' : 'OFF'}`,
    title: 'Selective emissive bloom, AgX tone mapping, and boost vignette in 3D WebGL view',
    attrs: {
      type: 'button',
      'data-act': 'toggle-post-fx',
      'data-role': 'settings-post-fx-toggle',
      'aria-pressed': getPostFx() ? 'true' : 'false',
    },
    onClick: () => {
      const next = !getPostFx();
      if (typeof ctx.actions.setPostFx === 'function') ctx.actions.setPostFx(next);
      else if (typeof ctx.store.setPostFx === 'function') ctx.store.setPostFx(next);
    },
  });
  const soundBtn = el('button', {
    class: 'btn',
    text: `Sound FX: ${getSoundEnabled() ? 'ON' : 'OFF'}`,
    title: 'Synthesized forklift motor, hydraulic mast, and delivery cues (muted by default)',
    attrs: {
      type: 'button',
      'data-act': 'toggle-sound',
      'aria-pressed': getSoundEnabled() ? 'true' : 'false',
    },
    onClick: () => {
      const next = !getSoundEnabled();
      if (typeof ctx.actions.setSoundEnabled === 'function') ctx.actions.setSoundEnabled(next);
      else if (typeof ctx.store.setSoundEnabled === 'function') ctx.store.setSoundEnabled(next);
    },
  });
  const initVolPct = getSoundVolumePct();
  const volValue = el('span', { class: 'muted num', text: `${initVolPct}%` });
  const volInput = el('input', {
    attrs: {
      type: 'range',
      min: '0',
      max: '100',
      step: '1',
      value: String(initVolPct),
      'aria-label': 'Sound volume',
      'data-act': 'sound-volume',
    },
  });
  volInput.disabled = !getSoundEnabled();
  volInput.style.flex = '1 1 110px';
  volInput.addEventListener('input', () => {
    const pct = Math.min(100, Math.max(0, Math.round(Number(volInput.value) || 0)));
    volValue.textContent = `${pct}%`;
    const vol = pct / 100;
    if (typeof ctx.actions.setSoundVolume === 'function') ctx.actions.setSoundVolume(vol);
    else if (typeof ctx.store.setSoundVolume === 'function') ctx.store.setSoundVolume(vol);
  });
  sections.get('settings')!.append(
    el('div', { class: 'sub', text: 'Camera' }),
    el('div', { class: 'row' }, [
      el('button', { class: 'btn', text: 'Fit floor', attrs: { type: 'button' }, onClick: () => ctx.actions.fit() }),
      el('button', { class: 'btn', text: 'Zoom +', attrs: { type: 'button' }, onClick: () => ctx.actions.zoomBy(1.2) }),
      el('button', { class: 'btn', text: 'Zoom −', attrs: { type: 'button' }, onClick: () => ctx.actions.zoomBy(1 / 1.2) }),
    ]),
    el('div', { class: 'row' }, [driveCamBtn]),
    el('div', { class: 'row' }, [el('span', { class: 'muted', text: 'View' }), viewModeRow]),
    el('div', {
      class: 'hint',
      text: 'Switch between Iso, 3rd-person Chase (K), and first-person Cab (P) while driving. Fixed Floor / Forklift Up (R) rotates Iso.',
    }),
    el('div', { class: 'row' }, [arcadeIsoBtn]),
    el('div', {
      class: 'hint',
      text: 'In Fixed-Floor Iso, WASD / arrows steer toward the screen direction you press. Chase, Cab, and Forklift Up always use classic car steering.',
    }),
    el('div', { class: 'sub', text: 'HUD & Visuals' }),
    el('div', { class: 'row' }, [el('span', { class: 'muted', text: 'HUD Style' }), hudStyleRow]),
    el('div', { class: 'row' }, [el('span', { class: 'muted', text: 'Quality' }), qualityRow]),
    el('div', { class: 'row' }, [shiftLightingBtn, visualFxBtn]),
    el('div', { class: 'row' }, [postFxBtn, soundBtn]),
    el('label', { class: 'row' }, [el('span', { class: 'muted', text: 'Volume' }), volInput, volValue]),
    el('div', { class: 'sub', text: 'Gameplay' }),
    el('div', { class: 'row' }, [rackLiftBtn]),
    el('div', { class: 'hint', text: 'Tap E for a normal one-press grab. Hold E at racks to raise forks to shelf L1 / L2 / L3 and release in the sweet spot for a bonus.' }),
    el('div', { class: 'row' }, [dispatchBtn]),
    el('div', { class: 'hint', text: 'Once per Blitz run: pick a dispatch move in 8 s and see what Gemini would have done.' }),
  );

  const modules: UiModule[] = [fleet, presence, value, network];
  let lastSettingsKey = '';
  return {
    panels,
    update() {
      const { store, actions } = ctx;
      const id = store.ui.flyout;
      const open = id !== null && id !== 'board';
      root.hidden = !open;
      if (!open) return;
      setText(title, FLYOUT_TITLES[id]);
      for (const [sid, s] of sections) s.hidden = sid !== id;
      if (id === 'modes') {
        modesPicker.update({
          activeMode: resolveMenuMode(),
          weeklyLabel: store.weeklyTrial?.label,
        });
      }
      if (id === 'layers') {
        layersView.render(JSON.stringify(store.layers), () =>
          LAYER_ROWS.map(([k, label, tip]) => {
            const box = el('input', { attrs: { type: 'checkbox', 'data-layer': k } });
            box.checked = Boolean(store.layers[k]);
            box.addEventListener('change', () => actions.toggleLayer(k));
            return el('label', { class: 'layer-row', title: tip }, [box, el('span', { text: label })]);
          }),
        );
      }
      if (id === 'settings') {
        const headingUp = getCamMode() === 'headingUp';
        const viewMode = getViewMode();
        const arcadeIsoOn = getArcadeIsoSteer();
        const hudStyle = getHudStyle();
        const on = store.isRackLiftEnabled();
        // Site doesn't grade lifts (server kill switch) → the minigame is ungraded practice here.
        const graded = store.isRackLiftGraded();
        const dc = store.ui.dispatchersCall;
        const dcServer = Boolean(store.limits?.dispatchersCall);
        const shiftLightOn = getShiftLighting();
        const visualFxOn = getVisualFx();
        const postFxOn = getPostFx();
        const gfxQuality = getGraphicsQuality();
        const soundOn = getSoundEnabled();
        const volPct = getSoundVolumePct();
        const settingsKey = JSON.stringify([
          headingUp,
          viewMode,
          arcadeIsoOn,
          hudStyle,
          on,
          graded,
          dc,
          dcServer,
          shiftLightOn,
          visualFxOn,
          postFxOn,
          gfxQuality,
          soundOn,
          volPct,
        ]);
        if (settingsKey !== lastSettingsKey) {
          lastSettingsKey = settingsKey;
          setText(driveCamBtn, `Drive Camera: ${headingUp ? 'Forklift Up (Rotate Floor)' : 'Fixed Floor'}`);
          driveCamBtn.setAttribute('aria-pressed', headingUp ? 'true' : 'false');
          driveCamBtn.classList.toggle('active', headingUp);
          setText(arcadeIsoBtn, `Arcade Iso Steering: ${arcadeIsoOn ? 'ON' : 'OFF'}`);
          arcadeIsoBtn.setAttribute('aria-pressed', arcadeIsoOn ? 'true' : 'false');
          arcadeIsoBtn.classList.toggle('active', arcadeIsoOn);
          for (const hs of ['arcade', 'dispatch'] as const) {
            const active = hudStyle === hs;
            hudStyleBtns[hs].classList.toggle('on', active);
            hudStyleBtns[hs].setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          for (const m of ['iso', 'chase', 'cab'] as const) {
            const active = viewMode === m;
            viewModeBtns[m].classList.toggle('on', active);
            viewModeBtns[m].setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          setText(rackLiftBtn, `Rack Lift Minigame: ${on ? 'ON' : 'OFF'}${on && !graded ? ' (practice)' : ''}`);
          rackLiftBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
          rackLiftBtn.classList.toggle('active', on);
          setText(dispatchBtn, `Dispatcher's Call: ${dc ? 'ON' : 'OFF'}${dcServer ? '' : ' (site off)'}`);
          dispatchBtn.setAttribute('aria-pressed', dc ? 'true' : 'false');
          dispatchBtn.classList.toggle('active', dc && dcServer);
          setText(shiftLightingBtn, `Shift Lighting: ${shiftLightOn ? 'ON' : 'OFF'}`);
          shiftLightingBtn.setAttribute('aria-pressed', shiftLightOn ? 'true' : 'false');
          shiftLightingBtn.classList.toggle('active', shiftLightOn);
          setText(visualFxBtn, `Particles & Lean: ${visualFxOn ? 'ON' : 'OFF'}`);
          visualFxBtn.setAttribute('aria-pressed', visualFxOn ? 'true' : 'false');
          visualFxBtn.classList.toggle('active', visualFxOn);
          for (const q of ['low', 'medium', 'high', 'ultra'] as const) {
            const active = gfxQuality === q;
            qualityBtns[q].classList.toggle('on', active);
            qualityBtns[q].setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          const postFxBypassedByLow = gfxQuality === 'low';
          setText(
            postFxBtn,
            postFxBypassedByLow
              ? 'Bloom & Post-FX: OFF (Low)'
              : `Bloom & Post-FX: ${postFxOn ? 'ON' : 'OFF'}`,
          );
          postFxBtn.disabled = postFxBypassedByLow;
          postFxBtn.setAttribute('aria-pressed', !postFxBypassedByLow && postFxOn ? 'true' : 'false');
          postFxBtn.classList.toggle('active', !postFxBypassedByLow && postFxOn);
          setText(soundBtn, `Sound FX: ${soundOn ? 'ON' : 'OFF'}`);
          soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
          soundBtn.classList.toggle('active', soundOn);
          volInput.disabled = !soundOn;
          if (volInput.value !== String(volPct)) volInput.value = String(volPct);
          setText(volValue, `${volPct}%`);
        }
      }
      for (const m of modules) {
        try {
          m.update();
        } catch (err) {
          console.error('flyout update failed', err);
        }
      }
    },
  };
}
