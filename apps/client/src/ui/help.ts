/**
 * Intro modal (`#help`): "How to Play" (default view) with a single "🧠 How the AI works" link that
 * swaps to the AI Inside + Decision Lifecycle explainer (and "← How to Play" back), plus a "✨ What's new"
 * changelog view (src/changelog.ts) with a NEW dot until the latest release has been opened. Shown on load (unless `warehouse.help.seen === 'skip'`)
 * and reopened anytime via `?` or the top-right `Intro & Rules ?` toolbar button.
 */
import type { CameraViewMode } from './types.js';
import type { UiCtx, UiModule } from './context.js';
import { button, el, kbd, setText } from './dom.js';
import type { ForkliftClass } from '@warehouse/protocol';
import { CHASSIS_OPTIONS } from './contractPick.js';
import { HOTKEYS } from './hotkeys.js';
import { forkliftIcon } from './forkliftIcon.js';
import { createFocusTrap, type TrapContainer } from './focusTrap.js';
import type { StorageLike } from './panel.js';
import { dailyBest, dailyLeaderText, dailyResetText, dailyYouText, todayDaily } from './daily.js';
import { mountModePicker, type GameModeId } from './modePicker.js';
import { CHANGE_KIND_LABEL, CHANGELOG, formatReleaseDate, hasUnseenChanges, markChangelogSeen } from '../changelog.js';

export const HELP_SEEN_KEY = 'warehouse.help.seen';

/** Sentinel for the "Drive" step icon — rendered as the inline SVG forklift (no forklift emoji exists). */
const FORKLIFT_ICON = 'forklift';

function forkliftIconEl(): HTMLElement {
  const wrap = el('div', { class: 'intro-step__icon', attrs: { 'aria-hidden': 'true' } });
  wrap.append(forkliftIcon());
  return wrap;
}

/**
 * `ai` and `lifecycle` both open the single "How the AI works" view (both panes stacked).
 * `whatsnew` opens the changelog (src/changelog.ts).
 */
export type IntroTab = 'play' | 'ai' | 'lifecycle' | 'whatsnew';

export interface HelpModule extends UiModule {
  switchTab(tab: IntroTab): void;
  /** "Start driving →" (button, Enter hotkey): validates the optional callsign, then drives. */
  start(): void;
}

/** Start button label: "Connecting…" while a drive is queued before the welcome arrived. */
export function introStartLabel(pendingDrive: boolean): string {
  return pendingDrive ? 'Connecting…' : 'Start driving →';
}

/** Primary arcade title-screen CTA label ("▶ PLAY" / "Connecting…"). */
export function introPlayLabel(pendingDrive: boolean): string {
  return pendingDrive ? 'Connecting…' : '▶ PLAY';
}

/** Compact 1-line live shard indicator shown on the title screen hero stage. */
export function introLiveShardText(
  siteId: string | null | undefined,
  vehicleCount: number,
  welcomed: boolean,
): string {
  const site = (siteId || 'den-1').toUpperCase();
  if (!welcomed) return `Waking ${site}…`;
  return vehicleCount > 0 ? `${site} · ${vehicleCount} rolling` : `${site} · LIVE`;
}

/** How frequently the cold-start quip rotates while a sleeping warehouse shard spins up. */
export const SPINUP_ROTATE_MS = 2_600;

/** Cheeky status quips shown on the Intro modal while a scale-to-zero shard wakes on Cloud Run. */
export const INTRO_SPINUP_QUIPS: readonly string[] = [
  'We let the warehouse nap between shifts so our Cloud Run bill stays ~$10/mo instead of $190/mo. Rattling the roll-up door now…',
  'Evicting 20 AI forklifts from their union-mandated espresso break and confiscating the tiny crossword puzzles…',
  'Pumping 80 miniature isometric tires to 10 Hz pressure and sweeping last shift’s dropped pallets under a rack…',
  'Booting Gemini 3.5 Flash-Lite dispatchers and reminding them that "RAM THE SHIPPING BAY" is not an OSHA-approved directive…',
  'Almost warm — unlocking the ignition keys, un-stacking the safety cones, and pre-heating the battery pads…',
];

export interface IntroSpinupState {
  welcomed: boolean;
  pendingDrive: boolean;
  elapsedMs: number;
  siteId?: string | null;
}

export interface IntroSpinupStatus {
  tone: 'waking' | 'ready';
  badge: string;
  headline: string;
  quip: string;
}

/**
 * Computes the live warehouse spin-up banner copy for the Intro modal.
 * Entertains visitors during the ~5–12s Pattern A Cloud Run cold start, then confirms 10 Hz readiness.
 */
export function introSpinupStatus(state: IntroSpinupState): IntroSpinupStatus {
  const site = (state.siteId || 'den-1').toUpperCase();
  if (state.welcomed) {
    return {
      tone: 'ready',
      badge: `⚡ ${site} LIVE`,
      headline: 'Warehouse floor is awake, caffeinated, and ticking at 10 Hz.',
      quip: 'All 20 AI forklifts have hidden their espresso cups and are pretending they were working the whole time.',
    };
  }
  const safeElapsed = Math.max(0, state.elapsedMs);
  const idx = Math.floor(safeElapsed / SPINUP_ROTATE_MS) % INTRO_SPINUP_QUIPS.length;
  const secs = Math.max(1, Math.floor(safeElapsed / 1000));
  const headline = state.pendingDrive
    ? `Door queued — dropping you onto ${site} the instant the lights click on (${secs}s)…`
    : `Waking ${site} from scale-to-zero nap (~5–12s cold start)…`;
  return {
    tone: 'waking',
    badge: state.pendingDrive ? `⏳ WAKING ${site} · ${secs}s` : `☕ WAKING ${site}`,
    headline,
    quip: INTRO_SPINUP_QUIPS[idx]!,
  };
}

export interface HelpMountOptions {
  /** Current saved or default callsign to display in the assigned callsign badge. */
  getCallsign?: () => string;
  /** Optional override for whether mobile/touch joystick controls are active. */
  isMobile?: boolean | (() => boolean);
  /** Where the "What's new" seen marker lives (localStorage in the browser). */
  storage?: StorageLike | null;
}

/** Touch / mobile controls shown in "All controls" when on a mobile / coarse-pointer viewport. */
export const TOUCH_CONTROLS: ReadonlyArray<{ control: string; action: string }> = [
  { control: 'Joystick', action: 'Drag bottom-left thumbstick to steer (instant manual takeover from Co-Pilot)' },
  { control: 'Boost', action: 'Hold bottom-right Boost (+120% speed; collisions drop carried pallets!)' },
  { control: 'Pick / Drop / Charge', action: 'Pick up pallet, drop at bay, clear spill, or start charging' },
  { control: 'Take #Order', action: 'Tap bottom-right action button (or an order card) to claim an order offer' },
  { control: '🤖 Auto / 🕹️ Manual', action: 'Tap top-right HUD button to toggle Co-Pilot autopilot or manual driving' },
  { control: 'Tap Forklift', action: 'Inspect any forklift’s Gemini model, persona, latency, and last decision' },
  { control: 'Pinch / Drag', action: 'Pinch to zoom · drag the floor to pan the camera in Floor view' },
  { control: 'Drive Camera', action: 'Switch between Fixed Floor aspect and Forklift Up (rotating floor) in ☰ → View / Settings' },
  { control: '☰ Menu', action: 'Open Floor / Drive switcher, Standings, Tune Co-Pilot, and settings' },
];

/**
 * Returns `true` when the client is on a mobile / coarse-pointer viewport where the virtual
 * joystick (`#touchControls`) is used instead of keyboard buttons.
 */
export function isTouchControlsEnvironment(override?: boolean | (() => boolean)): boolean {
  if (typeof override === 'function') return Boolean(override());
  if (typeof override === 'boolean') return override;
  try {
    if (typeof window !== 'undefined') {
      if (
        typeof window.innerWidth === 'number' &&
        window.innerWidth > 0 &&
        typeof window.innerHeight === 'number' &&
        window.innerHeight > 0 &&
        (window.innerWidth <= 900 || window.innerHeight <= 500)
      ) {
        return true;
      }
      if (typeof window.matchMedia === 'function') {
        if (
          window.matchMedia('(pointer: coarse)').matches ||
          window.matchMedia('(hover: none)').matches ||
          window.matchMedia('(max-width: 900px), (max-height: 500px), (pointer: coarse), (hover: none)').matches
        ) {
          return true;
        }
      }
    }
  } catch {
    /* non-DOM environment */
  }
  return false;
}

/**
 * Returns `true` both on first visit (`null`) and on subsequent visits (`'1'`),
 * only returning `false` if `warehouse.help.seen === 'skip'`.
 */
export function shouldShowHelpOnBoot(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(HELP_SEEN_KEY) !== 'skip';
  } catch {
    return true;
  }
}

export function markHelpSeen(storage: StorageLike | null | undefined): void {
  try {
    storage?.setItem(HELP_SEEN_KEY, '1');
  } catch {
    /* storage unavailable (private mode): help simply shows again next time */
  }
}

export function mountHelp(overlay: HTMLElement, ctx: UiCtx, opts: HelpMountOptions = {}): HelpModule {
  const b = (t: string): HTMLElement => el('b', { text: t });

  const assignedBadge = el('span', {
    class: 'intro-callsign-badge num',
    attrs: { id: 'introAssignedCallsign', 'data-role': 'intro-assigned-callsign' },
    text: 'Assigning…',
  });

  function enterFloor(): void {
    // Wired client: startDriving queues the drive (intro stays up, "Connecting…") until welcome.
    if (typeof ctx.actions.startDriving === 'function') {
      ctx.actions.startDriving();
      return;
    }
    ctx.actions.showHelp(false);
    // Drop the player straight into a forklift so WASD works immediately.
    // If evicted while reading the intro, driveFromFloor re-requests a fresh driver seat.
    if (ctx.store.you) {
      if (ctx.store.evictedReason !== null && typeof ctx.actions.driveFromFloor === 'function') {
        ctx.actions.driveFromFloor();
      } else {
        ctx.actions.quickDrive();
      }
    }
  }

  let lastEnterAt = 0;
  function tryEnterFloor(): void {
    if (startBtn.disabled) return;
    if (ctx.store.ui.pendingDrive && (!ctx.store.welcomed || !ctx.store.you)) return;
    const now = Date.now();
    if (now - lastEnterAt < 250 && !ctx.store.ui.helpOpen) return;
    lastEnterAt = now;
    enterFloor();
  }

  const startBtn = el('button', {
    class: 'btn drive intro-start-btn',
    attrs: { type: 'submit', 'data-action': 'close-intro', 'aria-label': 'Play — Start driving' },
    text: introPlayLabel(false),
    onClick: (ev) => {
      ev.preventDefault();
      tryEnterFloor();
    },
  });

  // ---- view switch: Controls & Rules drawer toggle + AI explainer + What's new + back ----
  let controlsOpen = false;
  const controlsToggleBtn = button('📖 Controls & Rules', 'btn intro-controls-link', () => {
    setControlsOpen(!controlsOpen);
  });
  controlsToggleBtn.dataset.role = 'intro-controls-toggle';
  controlsToggleBtn.setAttribute('aria-expanded', 'false');

  const aiLink = button('🧠 How the AI works', 'btn intro-ai-link', () => switchTab('ai'));
  aiLink.dataset.introTab = 'ai';
  aiLink.setAttribute('aria-expanded', 'false');

  const backLink = button('← How to Play', 'btn intro-back-link', () => switchTab('play'));
  backLink.dataset.introTab = 'play';
  backLink.hidden = true;

  const newDot = el('span', { class: 'intro-new-dot', text: 'NEW', attrs: { 'data-role': 'whats-new-dot' } });
  newDot.hidden = !hasUnseenChanges(opts.storage);
  const whatsNewLink = el(
    'button',
    {
      class: 'btn intro-ai-link intro-whatsnew-link',
      attrs: { type: 'button' },
      onClick: () => switchTab('whatsnew'),
    },
    ["✨ What's new", newDot],
  );
  whatsNewLink.dataset.introTab = 'whatsnew';

  // Floor Trials is a second way to play, so it sits next to Start driving in the pinned footer
  // (always visible) instead of among the info tabs at the top of a scrolling card.
  const trialsLink = el(
    'a',
    {
      class: 'btn intro-trials-btn',
      title: 'Six solo stacking challenges with 3-star par times',
      attrs: { href: '/trials.html', 'data-role': 'intro-trials-link' },
    },
    ['★ Floor Trials'],
  );

  // ---- How to Play ----
  const step = (n: string, icon: string, title: string, body: Array<Node | string> | HTMLElement): HTMLElement =>
    el('li', { class: 'intro-step' }, [
      icon === FORKLIFT_ICON
        ? forkliftIconEl()
        : el('div', { class: 'intro-step__icon', text: icon, attrs: { 'aria-hidden': 'true' } }),
      el('div', { class: 'intro-step__num', text: n }),
      el('h3', { class: 'intro-step__title', text: title }),
      Array.isArray(body) ? el('p', { class: 'intro-step__body' }, body) : body,
    ]);

  const step1Body = el('p', { class: 'intro-step__body' }, [
    'Hit ',
    b('Start driving'),
    ' to grab a forklift. Steer with ',
    kbd('W'),
    kbd('A'),
    kbd('S'),
    kbd('D'),
    '.',
  ]);
  const step2Body = el('p', { class: 'intro-step__body' }, ['Pull up to a glowing pallet and press ', kbd('E'), '.']);
  const step3Body = el('p', { class: 'intro-step__body' }, ['Drop it at the blue Shipping Bay with ', kbd('E'), '.']);
  const perfectLiftChip = el('span', { class: 'intro-chip' }, ['+$5–$10 perfect lift']);
  perfectLiftChip.hidden = true;
  // First-time players learn the crash rule up front; returning players get the short tip.
  let firstVisit = true;
  try {
    firstVisit = (opts.storage?.getItem(HELP_SEEN_KEY) ?? null) === null;
  } catch {
    /* storage unavailable: treat as first visit */
  }
  const boostTail = firstVisit ? ' to boost — crashing drops your load' : ' to boost';
  const boostChip = el('span', { class: 'intro-chip' }, ['Hold ', kbd('Shift'), boostTail]);
  const chargeChip = el('span', { class: 'intro-chip' }, ['🔋 Low? Park on a green pad, press ', kbd('E')]);
  const manualSteeringText = el('span', { text: ' WASD steering & physics' });
  const manualOfferText = el('span', { text: ' Ranks 3 offers (Q), auto-picks in 5s' });
  const glassBoxDesc = el('p', {
    class: 'ai-concept-desc',
    text: 'Click any AI forklift to see its Gemini model, latency, and why it made its last move. If a call fails, the truck holds and shows the real error — zero silent fallbacks.',
  });

  let hotkeyECell: HTMLElement | null = null;
  const hotkeyRows = HOTKEYS.map((h) => {
    const actionCell = el('td', {
      text: h.key === 'E' ? 'Pick up pallet, drop at bay, or start charging' : h.action,
    });
    if (h.key === 'E') hotkeyECell = actionCell;
    return el('tr', {}, [el('td', {}, [kbd(h.key)]), actionCell]);
  });

  let touchInteractCell: HTMLElement | null = null;
  const touchControlRows = TOUCH_CONTROLS.map((c) => {
    const actionCell = el('td', { text: c.action });
    if (c.control === 'Pick / Drop / Charge') touchInteractCell = actionCell;
    return el('tr', {}, [el('td', {}, [kbd(c.control)]), actionCell]);
  });

  const controlsTable = el('table', { class: 'keys' }, hotkeyRows);

  const liftModeBtn = el('button', {
    class: 'btn intro-lift-toggle',
    text: `Lift Mode: ${ctx.store.isRackLiftEnabled() ? 'ON' : 'OFF'}`,
    title: 'Toggle Lift Mode feature flag: 3D vertical rack shelf lifting (L1 Low / L2 Mid / L3 High)',
    attrs: {
      type: 'button',
      'data-act': 'toggle-rack-lift',
      'data-action': 'toggle-lift-mode',
      'data-role': 'lift-mode-toggle',
      'aria-pressed': ctx.store.isRackLiftEnabled() ? 'true' : 'false',
      'aria-expanded': ctx.store.isRackLiftEnabled() ? 'true' : 'false',
      'aria-controls': 'introLiftExplainer',
    },
    onClick: () => {
      const next = !ctx.store.isRackLiftEnabled();
      ctx.store.setRackLiftMinigame(next);
      syncRackLiftHelp(ctx.store.isRackLiftEnabled(), isTouchControlsEnvironment(opts.isMobile));
    },
  });

  const liftExplainer = el('div', {
    class: 'intro-lift-explainer',
    attrs: {
      id: 'introLiftExplainer',
      'data-role': 'lift-mode-explainer',
      role: 'region',
      'aria-label': 'How Lift Mode works',
    },
  });
  liftExplainer.hidden = true;

  const liftModeBox = el(
    'div',
    {
      class: 'intro-lift-mode',
      attrs: { 'data-role': 'intro-lift-mode', 'data-enabled': ctx.store.isRackLiftEnabled() ? 'true' : 'false' },
    },
    [
      el('div', { class: 'intro-lift-mode__bar' }, [
        el('div', { class: 'intro-lift-mode__info' }, [
          el('span', { class: 'intro-lift-mode__title' }, ['🏗️ ', b('Lift Mode')]),
          el('span', {
            class: 'intro-lift-mode__sub',
            text: '3D rack lifting (L1–L3) with sweet-spot bonuses.',
          }),
        ]),
        liftModeBtn,
      ]),
      liftExplainer,
    ],
  );

  // ---- Daily Shift: today's shared run (same contracts for everyone + one personal modifier) ----
  const dailyBtn = el('button', {
    class: 'btn intro-lift-toggle',
    attrs: { type: 'button', 'data-role': 'intro-daily-toggle', 'data-action': 'toggle-daily' },
    onClick: () => {
      const next = ctx.store.ui.runMode === 'daily' ? 'blitz' : 'daily';
      if (typeof ctx.actions.setRunMode === 'function') ctx.actions.setRunMode(next);
      else ctx.store.ui.runMode = next;
      syncDailyHelp();
    },
  });
  const dailyTitleEl = el('span', { class: 'intro-lift-mode__title' });
  const dailySubEl = el('span', { class: 'intro-lift-mode__sub' });
  const dailyBox = el('div', { class: 'intro-lift-mode intro-daily', attrs: { 'data-role': 'intro-daily' } }, [
    el('div', { class: 'intro-lift-mode__bar' }, [
      el('div', { class: 'intro-lift-mode__info' }, [dailyTitleEl, dailySubEl]),
      dailyBtn,
    ]),
  ]);
  let dailySyncKey = '';
  const syncDailyHelp = (): void => {
    const info = todayDaily();
    const on = ctx.store.ui.runMode === 'daily';
    const best = dailyBest(opts.storage, info.dayKey);
    const reset = dailyResetText(info);
    const leader = dailyLeaderText(ctx.store.dailyBoard, info.dayKey);
    const you = dailyYouText(ctx.store.dailyBoard, info.dayKey);
    const key = JSON.stringify([info.dayKey, on, best, reset, leader, you]);
    if (key === dailySyncKey) return;
    dailySyncKey = key;
    dailyTitleEl.replaceChildren('📅 ', b(`Daily Shift #${info.number}`), ` · ${info.modifier.label}`);
    dailySubEl.textContent = `${info.modifier.blurb} Same 3 contracts for everyone today · ${reset}${best !== null ? ` · your best ${best} pts` : ''}.${leader ? ` ${leader}${you ? ` · ${you}` : ''}.` : ''}`;
    dailyBtn.textContent = on ? 'Daily: ON' : 'Play the Daily';
    dailyBtn.setAttribute('aria-pressed', String(on));
    dailyBtn.classList.toggle('active', on);
    dailyBox.dataset.enabled = on ? 'true' : 'false';
    dailyBox.classList.toggle('active', on);
  };
  syncDailyHelp();

  const getDriveCameraMode = () =>
    typeof ctx.store.driveCameraMode === 'function'
      ? ctx.store.driveCameraMode()
      : (ctx.store.ui?.driveCameraMode ?? 'fixed');

  const driveCameraBtn = el('button', {
    class: 'btn intro-lift-toggle',
    text: getDriveCameraMode() === 'headingUp' ? 'Forklift Up' : 'Fixed Floor',
    title: 'Toggle driving camera orientation (R): Fixed Floor aspect vs. Forklift Up (rotate floor orientation as you steer)',
    attrs: {
      type: 'button',
      'data-act': 'toggle-drive-camera',
      'data-action': 'toggle-drive-camera',
      'data-role': 'drive-camera-mode-toggle',
      'aria-pressed': getDriveCameraMode() === 'headingUp' ? 'true' : 'false',
    },
    // Same pattern as the Lift Mode button: flip the store directly, then resync this card.
    onClick: () => {
      const next = getDriveCameraMode() === 'headingUp' ? 'fixed' : 'headingUp';
      ctx.store.setDriveCameraMode(next);
      syncDriveCameraHelp();
    },
  });

  let lastDriveCameraMode: string | null = null;
  const syncDriveCameraHelp = (): void => {
    const mode = getDriveCameraMode();
    if (lastDriveCameraMode === mode) return;
    lastDriveCameraMode = mode;
    const headingUp = mode === 'headingUp';
    cameraBox.dataset.mode = mode;
    setText(driveCameraBtn, headingUp ? 'Forklift Up' : 'Fixed Floor');
    driveCameraBtn.setAttribute('aria-pressed', headingUp ? 'true' : 'false');
    driveCameraBtn.classList.toggle('active', headingUp);
    syncCameraBox();
  };

  // Highlight the Camera card like the Lift Mode card whenever any camera option is on.
  let lastCameraBoxOn: boolean | null = null;
  const syncCameraBox = (): void => {
    const on =
      getDriveCameraMode() === 'headingUp' ||
      ctx.store.isCabViewPref() ||
      Boolean(ctx.store.isChaseViewPref?.());
    if (lastCameraBoxOn === on) return;
    lastCameraBoxOn = on;
    cameraBox.dataset.enabled = on ? 'true' : 'false';
    cameraBox.classList.toggle('active', on);
  };

  const chaseViewBtn = el('button', {
    class: 'btn intro-lift-toggle',
    text: `Chase: ${ctx.store.isChaseViewPref?.() ? 'ON' : 'OFF'}`,
    title: 'Toggle Chase Cam (K): 3rd-person follow camera behind your forklift while driving.',
    attrs: {
      type: 'button',
      'data-act': 'toggle-chase-view',
      'data-role': 'intro-chase-view-toggle',
      'aria-pressed': ctx.store.isChaseViewPref?.() ? 'true' : 'false',
    },
    onClick: () => {
      ctx.store.toggleChaseView?.();
      syncChaseViewHelp();
      syncCabViewHelp();
    },
  });

  // Cab View: first-person from the forklift seat (auto-enables Lift Mode while in the cab).
  const cabViewBtn = el('button', {
    class: 'btn intro-lift-toggle',
    text: `Cab View: ${ctx.store.isCabViewPref() ? 'ON' : 'OFF'}`,
    title: 'Toggle Cab View (P): drive from the forklift seat in first person. Lift Mode is on while you are in the cab.',
    attrs: {
      type: 'button',
      'data-act': 'toggle-cab-view',
      'data-role': 'intro-cab-view-toggle',
      'aria-pressed': ctx.store.isCabViewPref() ? 'true' : 'false',
    },
    // Same pattern as the Lift Mode button: flip the store directly, then resync this card.
    onClick: () => {
      const next = !ctx.store.isCabViewPref();
      ctx.store.setCabView(next);
      syncCabViewHelp();
      syncChaseViewHelp();
    },
  });
  // One compact Camera card for both view controls (orientation + Chase / Cab), so the
  // intro fits on one screen.
  const cameraBox = el(
    'div',
    {
      class: 'intro-lift-mode intro-camera',
      attrs: {
        'data-role': 'intro-camera',
        'data-mode': getDriveCameraMode(),
        'data-cab': ctx.store.isCabViewPref() ? 'true' : 'false',
        'data-chase': ctx.store.isChaseViewPref?.() ? 'true' : 'false',
      },
    },
    [
      el('div', { class: 'intro-lift-mode__bar' }, [
        el('div', { class: 'intro-lift-mode__info' }, [
          el('span', { class: 'intro-lift-mode__title' }, ['🎥 ', b('Camera')]),
          el('span', {
            class: 'intro-lift-mode__sub',
            text: 'Rotate floor (R), Chase Cam (K), or drive from the seat (P).',
          }),
        ]),
        el('div', { class: 'intro-camera__btns' }, [driveCameraBtn, chaseViewBtn, cabViewBtn]),
      ]),
    ],
  );
  let lastChaseViewPref: boolean | null = null;
  const syncChaseViewHelp = (): void => {
    const on = Boolean(ctx.store.isChaseViewPref?.());
    if (lastChaseViewPref === on) return;
    lastChaseViewPref = on;
    cameraBox.dataset.chase = on ? 'true' : 'false';
    setText(chaseViewBtn, `Chase: ${on ? 'ON' : 'OFF'}`);
    chaseViewBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    chaseViewBtn.classList.toggle('active', on);
    syncCameraBox();
  };
  let lastCabViewPref: boolean | null = null;
  const syncCabViewHelp = (): void => {
    const on = ctx.store.isCabViewPref();
    if (lastCabViewPref === on) return;
    lastCabViewPref = on;
    cameraBox.dataset.cab = on ? 'true' : 'false';
    setText(cabViewBtn, `Cab View: ${on ? 'ON' : 'OFF'}`);
    cabViewBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    cabViewBtn.classList.toggle('active', on);
    syncCameraBox();
  };
  syncDriveCameraHelp();
  syncChaseViewHelp();
  syncCabViewHelp();

  // ---- Immediate Toy Controls Row: Pick Your Ride + View Pill + Sound Pill ----
  const RIDE_VIBES: Record<ForkliftClass, { icon: string; vibe: string }> = {
    counterbalance: { icon: FORKLIFT_ICON, vibe: 'All-Rounder' },
    reach: { icon: '↺', vibe: 'Tight Drift' },
    speedster: { icon: '⚡', vibe: 'Turbo Sniper' },
  };
  const getChassis = (): ForkliftClass =>
    typeof ctx.store.chassis === 'function' ? ctx.store.chassis() : (ctx.store.ui?.chassis ?? 'counterbalance');
  const chassisBtns = new Map<ForkliftClass, HTMLElement>();
  const chassisStrip = el(
    'div',
    {
      class: 'intro-ride-strip',
      attrs: { role: 'group', 'aria-label': 'Pick your ride', 'data-role': 'intro-chassis' },
    },
    CHASSIS_OPTIONS.map((opt) => {
      const meta = RIDE_VIBES[opt.id];
      const iconWrap = el('span', { class: 'intro-ride-card__icon', attrs: { 'aria-hidden': 'true' } });
      if (meta.icon === FORKLIFT_ICON) iconWrap.append(forkliftIcon());
      else iconWrap.textContent = meta.icon;
      const btn = el(
        'button',
        {
          class: `chassis-chip intro-ride-card${getChassis() === opt.id ? ' on' : ''}`,
          title: opt.tip,
          attrs: {
            type: 'button',
            'data-chassis': opt.id,
            'aria-pressed': String(getChassis() === opt.id),
          },
          onClick: () => {
            if (typeof ctx.actions.setChassis === 'function') ctx.actions.setChassis(opt.id);
            else ctx.store.setChassis?.(opt.id);
            syncChassisHelp();
          },
        },
        [
          iconWrap,
          el('span', { class: 'intro-ride-card__text' }, [
            el('span', { class: 'chassis-chip__name', text: opt.label }),
            el('span', { class: 'chassis-chip__meta', text: meta.vibe }),
          ]),
        ],
      );
      chassisBtns.set(opt.id, btn);
      return btn;
    }),
  );
  let lastChassis: ForkliftClass | null = null;
  const syncChassisHelp = (): void => {
    const cur = getChassis();
    if (lastChassis === cur) return;
    lastChassis = cur;
    for (const [id, btn] of chassisBtns) {
      const on = id === cur;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };
  syncChassisHelp();

  // Compact View Pill (Iso / Chase / Cab) right in the Toy Controls Row.
  const getCameraViewMode = (): CameraViewMode =>
    typeof ctx.store.cameraViewMode === 'function'
      ? ctx.store.cameraViewMode()
      : (ctx.store.ui?.cameraViewMode ?? (ctx.store.isCabViewPref?.() ? 'cab' : 'iso'));
  const selectCameraView = (mode: CameraViewMode): void => {
    if (typeof ctx.actions.setCameraViewMode === 'function') ctx.actions.setCameraViewMode(mode);
    else if (typeof ctx.store.setCameraViewMode === 'function') ctx.store.setCameraViewMode(mode);
    else if (mode === 'cab') ctx.store.setCabView?.(true);
    else ctx.store.setCabView?.(false);
    syncViewPill();
    syncChaseViewHelp();
    syncCabViewHelp();
  };
  const viewPillBtns = new Map<CameraViewMode, HTMLElement>();
  const VIEW_PILL_OPTIONS: ReadonlyArray<{ id: CameraViewMode; label: string; title: string; role?: string }> = [
    { id: 'iso', label: 'Iso', title: 'Isometric overview camera' },
    { id: 'chase', label: 'Chase', title: '3rd-person Chase Cam behind your forklift (K)' },
    {
      id: 'cab',
      label: 'Cab',
      title: 'First-person Cab View from the forklift seat (P)',
      role: 'intro-cab-view',
    },
  ];
  const viewPill = el(
    'div',
    {
      class: 'intro-view-pill',
      attrs: { role: 'group', 'aria-label': 'Camera view', 'data-role': 'intro-drive-camera' },
    },
    VIEW_PILL_OPTIONS.map((v) => {
      const active = getCameraViewMode() === v.id;
      const btn = el('button', {
        class: `seg-btn intro-view-pill__btn${active ? ' on' : ''}`,
        text: v.label,
        title: v.title,
        attrs: {
          type: 'button',
          'data-view-mode': v.id,
          ...(v.role ? { 'data-role': v.role } : {}),
          'aria-pressed': String(active),
        },
        onClick: () => selectCameraView(v.id),
      });
      viewPillBtns.set(v.id, btn);
      return btn;
    }),
  );
  let lastViewPillMode: CameraViewMode | null = null;
  const syncViewPill = (): void => {
    const mode = getCameraViewMode();
    if (lastViewPillMode === mode) return;
    lastViewPillMode = mode;
    for (const [id, btn] of viewPillBtns) {
      const active = id === mode;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  };
  syncViewPill();

  // 1-click Sound FX pill right next to the View Pill / PLAY (OFF until clicked — zero surprise autoplay).
  const getSoundOn = (): boolean =>
    typeof ctx.store.isSoundEnabled === 'function'
      ? ctx.store.isSoundEnabled()
      : Boolean(ctx.store.ui?.soundEnabled);
  const soundBtn = el('button', {
    class: `btn intro-sound-btn${getSoundOn() ? ' on' : ''}`,
    text: getSoundOn() ? '🔊 Sound ON' : '🔇 Sound OFF',
    title: 'Toggle forklift motor hum, combo chimes, and custom horns (off until clicked)',
    attrs: {
      type: 'button',
      'data-role': 'intro-sound-toggle',
      'data-act': 'toggle-sound',
      'aria-pressed': String(getSoundOn()),
    },
    onClick: () => {
      const next = !getSoundOn();
      if (typeof ctx.actions.setSoundEnabled === 'function') ctx.actions.setSoundEnabled(next);
      else if (typeof ctx.store.setSoundEnabled === 'function') ctx.store.setSoundEnabled(next);
      syncSoundHelp();
    },
  });
  let lastSoundOn: boolean | null = null;
  const syncSoundHelp = (): void => {
    const on = getSoundOn();
    if (lastSoundOn === on) return;
    lastSoundOn = on;
    setText(soundBtn, on ? '🔊 Sound ON' : '🔇 Sound OFF');
    soundBtn.classList.toggle('on', on);
    soundBtn.setAttribute('aria-pressed', String(on));
  };
  syncSoundHelp();

  const toyControlsRow = el('div', { class: 'intro-toy-row', attrs: { 'data-role': 'intro-toy-controls' } }, [
    el('div', { class: 'intro-toy-group intro-toy-group--ride' }, [
      el('span', { class: 'intro-toy-label', text: 'Pick Your Ride' }),
      chassisStrip,
    ]),
    el('div', { class: 'intro-toy-group intro-toy-group--quick' }, [
      el('span', { class: 'intro-toy-label', text: 'View & Sound' }),
      el('div', { class: 'intro-quick-toggles' }, [viewPill, soundBtn]),
    ]),
  ]);

  let lastRackLift: boolean | null = null;
  let lastMobile: boolean | null = null;
  const syncRackLiftHelp = (rackLift: boolean, mobile: boolean): void => {
    if (lastRackLift === rackLift && lastMobile === mobile) return;
    const modeChanged = lastMobile !== mobile;
    lastRackLift = rackLift;
    lastMobile = mobile;

    liftModeBox.dataset.enabled = rackLift ? 'true' : 'false';
    liftModeBox.classList.toggle('active', rackLift);
    liftModeBtn.textContent = `Lift Mode: ${rackLift ? 'ON' : 'OFF'}`;
    liftModeBtn.setAttribute('aria-pressed', rackLift ? 'true' : 'false');
    liftModeBtn.setAttribute('aria-expanded', rackLift ? 'true' : 'false');
    liftModeBtn.classList.toggle('active', rackLift);

    if (mobile) {
      step1Body.replaceChildren(
        'Tap ',
        b('Start driving'),
        ' to grab a forklift. Drag the bottom-left ',
        b('joystick'),
        ' to steer.',
      );
      if (rackLift) {
        step2Body.replaceChildren(
          'Pull up to a glowing pallet and tap ',
          kbd('Pick'),
          ' to grab it. At racks, hold ',
          kbd('Pick'),
          ' to raise forks (L1–L3) and release in the sweet spot for a bonus.',
        );
      } else {
        step2Body.replaceChildren('Pull up to a glowing pallet and tap ', kbd('Pick'), ' on the bottom-right.');
      }
      step3Body.replaceChildren('Drop it at the blue Shipping Bay by tapping ', kbd('Drop'), '.');
      boostChip.replaceChildren('Hold ', kbd('Boost'), boostTail);
      chargeChip.replaceChildren('🔋 Low? Park on a green pad, tap ', kbd('Charge'));
      manualSteeringText.textContent = ' Joystick steering & physics';
      manualOfferText.textContent = ' Ranks 3 offers, auto-picks in 5s';
      glassBoxDesc.textContent =
        'Tap any AI forklift to see its Gemini model, latency, and why it made its last move. If a call fails, the truck holds and shows the real error — zero silent fallbacks.';
    } else {
      step1Body.replaceChildren(
        'Hit ',
        b('Start driving'),
        ' to grab a forklift. Steer with ',
        kbd('W'),
        kbd('A'),
        kbd('S'),
        kbd('D'),
        '.',
      );
      if (rackLift) {
        step2Body.replaceChildren(
          'Pull up to a glowing pallet and tap ',
          kbd('E'),
          ' to grab it. At racks, hold ',
          kbd('E'),
          ' to raise forks (L1–L3) and release in the sweet spot for a bonus.',
        );
      } else {
        step2Body.replaceChildren('Pull up to a glowing pallet and press ', kbd('E'), '.');
      }
      step3Body.replaceChildren('Drop it at the blue Shipping Bay with ', kbd('E'), '.');
      boostChip.replaceChildren('Hold ', kbd('Shift'), boostTail);
      chargeChip.replaceChildren('🔋 Low? Park on a green pad, press ', kbd('E'));
      manualSteeringText.textContent = ' WASD steering & physics';
      manualOfferText.textContent = ' Ranks 3 offers (Q), auto-picks in 5s';
      glassBoxDesc.textContent =
        'Click any AI forklift to see its Gemini model, latency, and why it made its last move. If a call fails, the truck holds and shows the real error — zero silent fallbacks.';
    }

    if (rackLift) {
      perfectLiftChip.hidden = false;
      if (perfectLiftChip.style) {
        perfectLiftChip.style.display = '';
        perfectLiftChip.style.setProperty?.('display', '');
      }
      liftExplainer.hidden = false;
      if (liftExplainer.style) {
        liftExplainer.style.display = '';
        liftExplainer.style.setProperty?.('display', '');
      }
      const keyLabel = mobile ? 'Pick' : 'E';
      liftExplainer.replaceChildren(
        el('p', { class: 'intro-lift-explainer__lead' }, [
          b('How Lift Mode works: '),
          'Rack pallets sit on 3 shelf tiers (',
          b('L1 Low'),
          ', ',
          b('L2 Mid'),
          ', ',
          b('L3 High'),
          '). ',
          b('Tap'),
          ' ',
          kbd(keyLabel),
          ' for a standard grab: one press, no bonus, no penalty. ',
          b('Hold'),
          ' ',
          kbd(keyLabel),
          ' to raise your forks along the vertical gauge and release inside the green band for a bonus.',
        ]),
        el('div', { class: 'intro-lift-grades' }, [
          el('span', { class: 'intro-lift-grade good' }, [
            b('🎯 Perfect Lift (+$5 to +$8)'),
            ' · Release in the sweet spot (+speed boost; +$10 Slide & Snatch when braking in)',
          ]),
          el('span', { class: 'intro-lift-grade neutral' }, [
            b('✓ Clean Lift ($0)'),
            ' · Outer green band for a smooth grab with no penalty',
          ]),
          el('span', { class: 'intro-lift-grade bad' }, [
            b('⚠️ Rack Scrape (−$2 to −$4)'),
            ' · Miss the shelf band and trigger a brief fork wobble',
          ]),
        ]),
        el('p', {
          class: 'intro-lift-explainer__note',
          text: 'Shipping bays, floor spills, inbound docks, and green charging pads stay instant 1-tap actions.',
        }),
      );
      if (hotkeyECell) {
        hotkeyECell.textContent = 'Tap to pick / drop / charge · Hold at a rack to lift for a bonus (L1–L3)';
      }
      if (touchInteractCell) {
        touchInteractCell.textContent = 'Tap to pick / drop / charge / spill · Hold at a rack to lift for a bonus (L1–L3)';
      }
    } else {
      perfectLiftChip.hidden = true;
      if (perfectLiftChip.style) {
        perfectLiftChip.style.display = 'none';
        perfectLiftChip.style.setProperty?.('display', 'none');
      }
      liftExplainer.hidden = true;
      if (liftExplainer.style) {
        liftExplainer.style.display = 'none';
        liftExplainer.style.setProperty?.('display', 'none');
      }
      liftExplainer.replaceChildren();
      if (hotkeyECell) {
        hotkeyECell.textContent = 'Pick up pallet, drop at bay, or start charging';
      }
      if (touchInteractCell) {
        touchInteractCell.textContent = 'Pick up pallet, drop at bay, clear spill, or start charging';
      }
    }

    if (modeChanged) {
      controlsTable.replaceChildren(...(mobile ? touchControlRows : hotkeyRows));
    }
  };
  syncRackLiftHelp(ctx.store.isRackLiftEnabled(), isTouchControlsEnvironment(opts.isMobile));

  // ---- Unified 6-Mode Picker inside #help (Run 1 "Start driving →" CTA remains pinned below) ----
  const modePickerSlot = el('div', {
    class: 'intro-mode-picker',
    attrs: { id: 'modePickerSlot', 'data-role': 'mode-picker-slot' },
  });
  const resolveActiveGameMode = (): GameModeId => {
    const rm = ctx.store.ui.runMode;
    if (rm === 'daily' || rm === 'coop' || rm === 'heat' || rm === 'commander') return rm;
    return 'blitz';
  };
  const modePicker = mountModePicker(modePickerSlot, {
    variant: 'grid',
    storage: opts.storage,
    activeMode: resolveActiveGameMode(),
    weeklyLabel: ctx.store.weeklyTrial?.label,
    onSelectMode: (mode) => {
      if (typeof ctx.actions.selectGameMode === 'function') {
        ctx.actions.selectGameMode(mode);
        return;
      }
      if (mode === 'blitz' || mode === 'daily') {
        if (typeof ctx.actions.setRunMode === 'function') ctx.actions.setRunMode(mode);
        else ctx.store.ui.runMode = mode;
        tryEnterFloor();
      }
    },
  });
  const modePickerSection = el('div', { class: 'intro-mode-picker-wrap', attrs: { 'data-role': 'intro-mode-picker' } }, [
    el('div', { class: 'intro-mode-picker-head' }, [
      el('span', { class: 'sub', text: 'Game Modes' }),
    ]),
    modePickerSlot,
  ]);

  const launchpad = el('div', { class: 'intro-launchpad', attrs: { 'data-role': 'intro-launchpad' } }, [
    modePickerSection,
    toyControlsRow,
  ]);

  const rulesPanel = el(
    'div',
    {
      class: 'intro-rules-panel',
      attrs: { id: 'introRulesPanel', 'data-role': 'intro-rules-panel' },
    },
    [
      el('ol', { class: 'intro-steps' }, [
        step('1', FORKLIFT_ICON, 'Drive', step1Body),
        step('2', '📦', 'Pick up', step2Body),
        step('3', '🏁', 'Deliver', step3Body),
      ]),
      el('div', { class: 'intro-chips' }, [
        el('span', { class: 'intro-chip good' }, [b('+10'), ' pallet']),
        el('span', { class: 'intro-chip accent' }, [b('+40'), ' ★ rush order']),
        perfectLiftChip,
        el('span', { class: 'intro-chip bad' }, [b('−15'), ' crash']),
        boostChip,
        chargeChip,
      ]),
      el('p', { class: 'intro-goal' }, ['Out-ship the AI forklifts and finish the shift ', b('#1'), '.']),
      dailyBox,
      // Lift Mode + Camera side by side; Lift Mode spans both columns while its explainer is open.
      el('div', { class: 'intro-options' }, [liftModeBox, cameraBox]),
      el(
        'aside',
        { class: 'intro-agent-banner', attrs: { 'data-role': 'intro-agent-banner' } },
        [
          el('div', { class: 'intro-agent-banner__copy' }, [
            el('strong', { text: '🤖 Your own agent can play too.' }),
            ' Connect your own agent and model via the SDK.',
          ]),
          el(
            'a',
            {
              class: 'btn intro-agent-banner__cta',
              attrs: { href: '/agents.html', 'data-role': 'intro-agents-link' },
            },
            ['Build an Agent →'],
          ),
        ],
      ),
      el('details', { class: 'intro-keys', attrs: { open: '' } }, [
        el('summary', { text: 'All controls' }),
        controlsTable,
      ]),
    ],
  );
  rulesPanel.hidden = true;

  const playPane = el(
    'section',
    { class: 'intro-pane', attrs: { 'data-pane': 'rules', role: 'region', 'aria-label': 'How to Play' } },
    [launchpad, rulesPanel],
  );

  // ---- The AI Inside ----
  const aiCard = (icon: string, title: string, body: string | HTMLElement): HTMLElement =>
    el('article', { class: 'ai-concept-card' }, [
      el('div', { class: 'ai-concept-card__icon', text: icon, attrs: { 'aria-hidden': 'true' } }),
      el('div', {}, [
        el('h4', { class: 'ai-concept-card__title', text: title }),
        typeof body === 'string' ? el('p', { class: 'ai-concept-desc', text: body }) : body,
      ]),
    ]);

  const aiPane = el(
    'section',
    {
      class: 'intro-pane',
      attrs: { 'data-pane': 'ai-concepts', role: 'region', 'aria-label': 'The AI Inside' },
    },
    [
      el('p', { class: 'intro-ai-lead' }, [
        'Every rival forklift splits work between the ',
        b('10 Hz Game Engine'),
        ' and a live ',
        b('Gemini (gemini-3.5-flash-lite)'),
        ' agent on Vertex AI:',
      ]),
      el('div', { class: 'ai-concept-grid' }, [
        aiCard(
          '⚡',
          'Fast reflexes, slow thinking',
          'Game Engine (10 Hz) runs locally: A* pathfinding, collision avoidance, P0 preemption, and auto-charging. Gemini plans in the background: contract picks (pre-fetched before drop-off), spill detours, shift cards, and tactics.',
        ),
        aiCard(
          '🏆',
          'Competing strategies',
          'Five AI personas compete — Sprinter, Steady, Batcher, Opportunist, Strategist — each pairing distinct engine physics (speed, safety buffer, 2-pallet forks, poaching) with its own Gemini strategy prompt.',
        ),
        aiCard('🔍', 'Glass-box decisions', glassBoxDesc),
        aiCard(
          '🛡️',
          'Safe, cheap prompts',
          'Typed floor and Co-Pilot commands pass 7-layer Model Armor screening. The engine pre-scores the top 6 orders into a compact JSON prompt so every Gemini call stays small and fast.',
        ),
      ]),
    ],
  );
  aiPane.hidden = true;

  // ---- Decision Lifecycle (Visual SVG Swimlane Diagram + Compact Comparison Matrix) ----
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgEl = (
    tag: string,
    attrs: Record<string, string | number> = {},
    children: Array<Element | Node | string> = [],
  ): Element => {
    const node =
      typeof document.createElementNS === 'function'
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class' && 'className' in node && typeof (node as HTMLElement).className === 'string') {
        (node as HTMLElement).className = String(v);
      }
      node.setAttribute(k, String(v));
    }
    for (const c of children) {
      node.append(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  };

  const lcChip = (label: string, tone: 'engine' | 'gemini' | 'hybrid' | 'warn'): HTMLElement =>
    el('span', { class: 'lc-chip num', attrs: { 'data-tone': tone }, text: label });

  const matrixRow = (
    modeLabel: string,
    tone: 'gemini' | 'engine' | 'hybrid',
    col2: Array<Node | string>,
    col3: Array<Node | string>,
    col4: Array<Node | string>,
  ): HTMLElement =>
    el('div', { class: 'lifecycle-matrix-row', attrs: { role: 'row', 'data-mode-tone': tone } }, [
      el('div', { class: 'lifecycle-matrix-cell lifecycle-matrix-mode', attrs: { role: 'rowheader' } }, [
        el('strong', { class: 'lifecycle-mode-name', text: modeLabel }),
      ]),
      el('div', { class: 'lifecycle-matrix-cell', attrs: { role: 'cell' } }, col2),
      el('div', { class: 'lifecycle-matrix-cell', attrs: { role: 'cell' } }, col3),
      el('div', { class: 'lifecycle-matrix-cell', attrs: { role: 'cell' } }, col4),
    ]);

  const lifecycleSvg = svgEl(
    'svg',
    {
      class: 'lifecycle-svg',
      viewBox: '0 0 760 250',
      role: 'img',
      'aria-label': 'Forklift decision lifecycle between 10 Hz Game Engine and async Gemini model',
    },
    [
      svgEl('desc', {}, [
        '4-Step Autonomous Decision Lifecycle: 1. Trigger & Pre-Score (lookahead pre-fetch ≤6 tiles from drop-off), 2. Queue & Prompt (gemini-3.5-flash-lite async priority queue), 3. Validate & Reserve, and 4. Drive & Deliver (Local A* pathfinding at 10 Hz).',
      ]),
      svgEl('defs', {}, [
        svgEl(
          'marker',
          {
            id: 'lcArrowGreen',
            viewBox: '0 0 10 10',
            refX: '8',
            refY: '5',
            markerWidth: '6',
            markerHeight: '6',
            orient: 'auto-start-reverse',
          },
          [svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: '#16a34a' })],
        ),
        svgEl(
          'marker',
          {
            id: 'lcArrowPurple',
            viewBox: '0 0 10 10',
            refX: '8',
            refY: '5',
            markerWidth: '6',
            markerHeight: '6',
            orient: 'auto-start-reverse',
          },
          [svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: '#7c3aed' })],
        ),
        svgEl(
          'marker',
          {
            id: 'lcArrowRed',
            viewBox: '0 0 10 10',
            refX: '8',
            refY: '5',
            markerWidth: '5',
            markerHeight: '5',
            orient: 'auto-start-reverse',
          },
          [svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: '#dc2626' })],
        ),
      ]),

      // ---- Top Swimlane: 10 Hz Game Engine (y=8..118) ----
      svgEl('rect', {
        x: 8,
        y: 8,
        width: 744,
        height: 110,
        rx: 10,
        fill: '#f0fdf4',
        stroke: '#86efac',
        'stroke-width': 1.5,
      }),
      svgEl(
        'text',
        {
          x: 24,
          y: 27,
          fill: '#15803d',
          'font-size': 12,
          'font-weight': 800,
          'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
          'letter-spacing': '0.03em',
        },
        ['● 10 Hz GAME ENGINE — CONTINUOUS LOCAL LOOP (EVERY 100ms)'],
      ),
      // Fast-path low battery pill on top-right
      svgEl('rect', {
        x: 454,
        y: 13,
        width: 284,
        height: 20,
        rx: 10,
        fill: '#dcfce7',
        stroke: '#86efac',
        'stroke-width': 1,
      }),
      svgEl(
        'text',
        {
          x: 596,
          y: 26.5,
          'text-anchor': 'middle',
          fill: '#166534',
          'font-size': 12,
          'font-weight': 700,
        },
        ['🔋 Low Battery (< chargeAt) → Charger'],
      ),

      // Node 1: 1. Drive & Avoid (x=22..208)
      svgEl('rect', {
        x: 22,
        y: 40,
        width: 186,
        height: 68,
        rx: 8,
        fill: '#ffffff',
        stroke: '#22c55e',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 34, y: 59, fill: '#0f172a', 'font-size': 12, 'font-weight': 800 }, [
        '1. Drive & Avoid',
      ]),
      svgEl(
        'text',
        {
          x: 196,
          y: 58,
          'text-anchor': 'end',
          fill: '#15803d',
          'font-size': 12,
          'font-weight': 700,
          'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
        },
        ['10 Hz'],
      ),
      svgEl('text', { x: 34, y: 78, fill: '#334155', 'font-size': 12, 'font-weight': 600 }, [
        'A* Path + 1–3 Tile Buffer',
      ]),
      svgEl('text', { x: 34, y: 94, fill: '#475569', 'font-size': 12 }, [
        'Yields, Brakes & Fork Lift',
      ]),

      // Arrow 1 -> 2 (x=208..234)
      svgEl('line', {
        x1: 208,
        y1: 74,
        x2: 234,
        y2: 74,
        stroke: '#16a34a',
        'stroke-width': 2,
        'marker-end': 'url(#lcArrowGreen)',
      }),

      // Node 2: 2. Trigger & Pre-Score (x=240..440)
      svgEl('rect', {
        x: 240,
        y: 40,
        width: 200,
        height: 68,
        rx: 8,
        fill: '#ffffff',
        stroke: '#22c55e',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 252, y: 59, fill: '#0f172a', 'font-size': 12, 'font-weight': 800 }, [
        '2. Trigger & Pre-Score',
      ]),
      svgEl('text', { x: 252, y: 78, fill: '#334155', 'font-size': 12, 'font-weight': 600 }, [
        'Idle OR ≤6 Tiles from Drop',
      ]),
      svgEl('text', { x: 252, y: 94, fill: '#475569', 'font-size': 12 }, [
        'Engine Ranks Top 6 Orders',
      ]),

      // Dashed Arrow 2 -> 4 (80px gap x=440..520, center x=480)
      svgEl('line', {
        x1: 440,
        y1: 78,
        x2: 514,
        y2: 78,
        stroke: '#16a34a',
        'stroke-width': 2,
        'stroke-dasharray': '4 3',
        'marker-end': 'url(#lcArrowGreen)',
      }),
      svgEl(
        'text',
        {
          x: 480,
          y: 67,
          'text-anchor': 'middle',
          fill: '#15803d',
          'font-size': 12,
          'font-weight': 700,
        },
        ['drives on'],
      ),

      // Node 4: 4. Validate & Deliver (x=520..736)
      svgEl('rect', {
        x: 520,
        y: 40,
        width: 216,
        height: 68,
        rx: 8,
        fill: '#ffffff',
        stroke: '#0d9488',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 532, y: 59, fill: '#0f172a', 'font-size': 12, 'font-weight': 800 }, [
        '4. Validate & Deliver',
      ]),
      svgEl('text', { x: 532, y: 78, fill: '#334155', 'font-size': 12, 'font-weight': 600 }, [
        'Verify Order ID · Log Latency',
      ]),
      svgEl('text', { x: 532, y: 94, fill: '#475569', 'font-size': 12 }, [
        'Chain Next Pick w/ 0ms Pause',
      ]),

      // ---- Bottom Swimlane: Gemini 3.5 Flash-Lite (y=144..242) ----
      svgEl('rect', {
        x: 8,
        y: 144,
        width: 744,
        height: 98,
        rx: 10,
        fill: '#f5f3ff',
        stroke: '#c4b5fd',
        'stroke-width': 1.5,
      }),
      svgEl(
        'text',
        {
          x: 24,
          y: 161,
          fill: '#6d28d9',
          'font-size': 12,
          'font-weight': 800,
          'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
          'letter-spacing': '0.03em',
        },
        ['✦ GEMINI 3.5 FLASH-LITE — ASYNC STRATEGY'],
      ),

      // Left summary badge inside Gemini lane
      svgEl('rect', {
        x: 22,
        y: 170,
        width: 96,
        height: 62,
        rx: 8,
        fill: '#ede9fe',
        stroke: '#c4b5fd',
        'stroke-width': 1,
      }),
      svgEl('text', { x: 70, y: 188, 'text-anchor': 'middle', fill: '#5b21b6', 'font-size': 12, 'font-weight': 800 }, [
        'Lookahead',
      ]),
      svgEl('text', { x: 70, y: 203, 'text-anchor': 'middle', fill: '#6d28d9', 'font-size': 12, 'font-weight': 600 }, [
        'Pre-Fetch ≤6',
      ]),
      svgEl('text', { x: 70, y: 218, 'text-anchor': 'middle', fill: '#6d28d9', 'font-size': 12 }, [
        'Tiles Early',
      ]),

      // Node 3a: 3a. Priority Queue (Max 4) (x=128..370)
      svgEl('rect', {
        x: 128,
        y: 170,
        width: 242,
        height: 62,
        rx: 8,
        fill: '#ffffff',
        stroke: '#8b5cf6',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 140, y: 188, fill: '#0f172a', 'font-size': 12, 'font-weight': 800 }, [
        '3a. Priority Queue (Max 4)',
      ]),
      svgEl('text', { x: 140, y: 205, fill: '#334155', 'font-size': 12, 'font-weight': 600 }, [
        'Spill > Contract > Cards > Tactics',
      ]),
      svgEl('text', { x: 140, y: 220, fill: '#475569', 'font-size': 12 }, [
        'Strips Untrusted Player Text',
      ]),

      // Arrow 3a -> 3b
      svgEl('line', {
        x1: 370,
        y1: 201,
        x2: 390,
        y2: 201,
        stroke: '#7c3aed',
        'stroke-width': 2,
        'marker-end': 'url(#lcArrowPurple)',
      }),

      // Node 3b: 3b. Persona Decision (x=396..600)
      svgEl('rect', {
        x: 396,
        y: 170,
        width: 204,
        height: 62,
        rx: 8,
        fill: '#ffffff',
        stroke: '#8b5cf6',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 408, y: 188, fill: '#0f172a', 'font-size': 12, 'font-weight': 800 }, [
        '3b. Persona Decision',
      ]),
      svgEl('text', { x: 408, y: 205, fill: '#334155', 'font-size': 12, 'font-weight': 600 }, [
        'Sprinter · Steady · Batcher',
      ]),
      svgEl('text', { x: 408, y: 220, fill: '#475569', 'font-size': 12 }, [
        'Opportunist · Strategist',
      ]),

      // Dashed Arrow 3b -> Error Branch
      svgEl('line', {
        x1: 600,
        y1: 201,
        x2: 610,
        y2: 201,
        stroke: '#dc2626',
        'stroke-width': 1.5,
        'stroke-dasharray': '3 2',
        'marker-end': 'url(#lcArrowRed)',
      }),

      // Error Branch Callout (x=614..744)
      svgEl('rect', {
        x: 614,
        y: 170,
        width: 130,
        height: 62,
        rx: 8,
        fill: '#fef2f2',
        stroke: '#fca5a5',
        'stroke-width': 1.5,
      }),
      svgEl('text', { x: 624, y: 188, fill: '#b91c1c', 'font-size': 12, 'font-weight': 800 }, [
        '⚠️ Real Error',
      ]),
      svgEl('text', { x: 624, y: 205, fill: '#991b1b', 'font-size': 12, 'font-weight': 600 }, [
        'Hold 3s',
      ]),
      svgEl('text', { x: 624, y: 220, fill: '#991b1b', 'font-size': 12 }, [
        '0 Mock Fallbacks',
      ]),

      // ---- Vertical Handoff Arrows Between Top Lane & Bottom Lane ----
      // Down Arrow: Node 2 -> Node 3a at x=355 (clear of bottom lane header text!)
      svgEl('line', {
        x1: 355,
        y1: 108,
        x2: 355,
        y2: 166,
        stroke: '#7c3aed',
        'stroke-width': 2,
        'stroke-dasharray': '3 2',
        'marker-end': 'url(#lcArrowPurple)',
      }),
      svgEl('rect', {
        x: 275,
        y: 122,
        width: 160,
        height: 18,
        rx: 9,
        fill: '#ede9fe',
        stroke: '#c4b5fd',
        'stroke-width': 1,
      }),
      svgEl(
        'text',
        {
          x: 355,
          y: 135,
          'text-anchor': 'middle',
          fill: '#6d28d9',
          'font-size': 12,
          'font-weight': 800,
          'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
        },
        ['↓ Async JSON (Top 6)'],
      ),

      // Up Arrow: Node 3b -> Node 4 at x=560
      svgEl('line', {
        x1: 560,
        y1: 170,
        x2: 560,
        y2: 112,
        stroke: '#7c3aed',
        'stroke-width': 2,
        'marker-end': 'url(#lcArrowPurple)',
      }),
      svgEl('rect', {
        x: 488,
        y: 122,
        width: 144,
        height: 18,
        rx: 9,
        fill: '#ede9fe',
        stroke: '#c4b5fd',
        'stroke-width': 1,
      }),
      svgEl(
        'text',
        {
          x: 560,
          y: 135,
          'text-anchor': 'middle',
          fill: '#6d28d9',
          'font-size': 12,
          'font-weight': 800,
          'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
        },
        ['↑ Chosen Order ID'],
      ),
    ],
  );

  const lifecyclePane = el(
    'section',
    {
      class: 'intro-pane',
      attrs: { 'data-pane': 'decision-lifecycle', role: 'region', 'aria-label': 'Decision Lifecycle' },
    },
    [
      el('div', { class: 'lifecycle-block' }, [
        el('div', { class: 'lifecycle-section-head' }, [
          el('h3', {
            class: 'lifecycle-section-title',
            text: 'Autonomous Decision Pipeline (10 Hz Engine ↔ Async Gemini)',
          }),
          el('span', {
            class: 'lifecycle-section-note',
            text: 'Pre-fetches ≤6 tiles before drop-off so AI trucks chain orders with 0ms pause',
          }),
        ]),
        el('div', { class: 'lifecycle-diagram lifecycle-diagram-card' }, [lifecycleSvg]),
      ]),
      el('div', { class: 'lifecycle-block' }, [
        el('h3', {
          class: 'lifecycle-section-title',
          text: 'Who Calls Gemini vs. Game Engine? (By Forklift Mode)',
        }),
        el(
          'div',
          {
            class: 'lifecycle-matrix',
            attrs: { role: 'table', 'aria-label': 'Forklift mode decision comparison' },
          },
          [
            el('div', { class: 'lifecycle-matrix-head', attrs: { role: 'row' } }, [
              el('div', { class: 'lifecycle-matrix-th', attrs: { role: 'columnheader' }, text: 'Forklift Mode' }),
              el('div', {
                class: 'lifecycle-matrix-th',
                attrs: { role: 'columnheader' },
                text: 'Driving & Safety (10 Hz)',
              }),
              el('div', {
                class: 'lifecycle-matrix-th',
                attrs: { role: 'columnheader' },
                text: 'Order & Spill Dispatch',
              }),
              el('div', {
                class: 'lifecycle-matrix-th',
                attrs: { role: 'columnheader' },
                text: 'If Gemini Is Slow / Fails',
              }),
            ]),
            matrixRow(
              '🤖 AI Fleet (F-01..F-20)',
              'gemini',
              [lcChip('● Engine', 'engine'), ' A* path, collision buffer, auto-charge'],
              [lcChip('✦ Gemini', 'gemini'), ' Pre-fetched ≤6 tiles before drop'],
              [lcChip('■ No Fallback', 'warn'), ' Holds 3s & shows real error'],
            ),
            matrixRow(
              '🕹️ Player Manual (Drive / Take Wheel)',
              'engine',
              [lcChip('● Human + Engine', 'engine'), manualSteeringText],
              [lcChip('● Engine Only', 'engine'), manualOfferText],
              [lcChip('● 0 LLM Calls', 'engine'), ' Pending requests stripped on takeover'],
            ),
            matrixRow(
              '🧭 Player Co-Pilot (Autopilot ON)',
              'hybrid',
              [lcChip('● Engine', 'engine'), ' A* path, collision buffer, auto-charge'],
              [lcChip('◆ Gemini + Armor', 'hybrid'), ' Parses typed rules & dispatches'],
              [lcChip('◆ 1.0s Fallback', 'hybrid'), ' Engine dispatches top order if ≥1s'],
            ),
          ],
        ),
      ]),
    ],
  );
  lifecyclePane.hidden = true;

  // ---- What's new: player-facing changelog curated from commits (src/changelog.ts) ----
  const whatsNewPane = el(
    'section',
    { class: 'intro-pane whatsnew-pane', attrs: { 'data-intro-pane': 'whatsnew', 'aria-label': "What's new" } },
    [
      el('p', { class: 'intro-subtitle muted', text: 'Recent features, upgrades and fixes on the floor.' }),
      ...CHANGELOG.map((rel) =>
        el('article', { class: 'whatsnew-release', attrs: { 'data-release': rel.date } }, [
          el('header', { class: 'whatsnew-release__head' }, [
            el('h3', { class: 'whatsnew-release__title', text: rel.title }),
            el('time', { class: 'whatsnew-release__date muted num', text: formatReleaseDate(rel.date), attrs: { datetime: rel.date } }),
          ]),
          el(
            'ul',
            { class: 'whatsnew-items' },
            rel.items.map((it) =>
              el('li', { class: `whatsnew-item whatsnew-item--${it.kind}` }, [
                el('span', { class: `whatsnew-kind whatsnew-kind--${it.kind}`, text: CHANGE_KIND_LABEL[it.kind] }),
                el('div', { class: 'whatsnew-item__text' }, [
                  el('b', { text: it.title }),
                  it.soon ? el('span', { class: 'intro-chip accent whatsnew-soon', text: 'Coming soon' }) : null,
                  el('p', { class: 'whatsnew-item__body', text: it.body }),
                  it.link
                    ? el('a', {
                        class: 'whatsnew-item__link',
                        text: it.link.label,
                        attrs: { href: it.link.href, target: '_blank', rel: 'noopener noreferrer' },
                      })
                    : null,
                ]),
              ]),
            ),
          ),
        ]),
      ),
    ],
  );
  whatsNewPane.hidden = true;

  function setControlsOpen(open: boolean): void {
    controlsOpen = open;
    if (open) {
      playPane.hidden = false;
      aiPane.hidden = true;
      lifecyclePane.hidden = true;
      whatsNewPane.hidden = true;
      aiLink.hidden = false;
      aiLink.setAttribute('aria-expanded', 'false');
      whatsNewLink.hidden = false;
      backLink.hidden = true;
    }
    launchpad.hidden = controlsOpen;
    rulesPanel.hidden = !controlsOpen;
    controlsToggleBtn.classList.toggle('on', controlsOpen);
    controlsToggleBtn.setAttribute('aria-expanded', String(controlsOpen));
    setText(controlsToggleBtn, controlsOpen ? '← Back to Title' : '📖 Controls & Rules');
  }

  function switchTab(tab: IntroTab): void {
    const view = tab === 'play' ? 'play' : tab === 'whatsnew' ? 'whatsnew' : 'ai';
    const ai = view === 'ai';
    controlsOpen = false;
    launchpad.hidden = false;
    rulesPanel.hidden = true;
    controlsToggleBtn.classList.remove('on');
    controlsToggleBtn.setAttribute('aria-expanded', 'false');
    setText(controlsToggleBtn, '📖 Controls & Rules');
    controlsToggleBtn.hidden = view !== 'play';
    playPane.hidden = view !== 'play';
    aiPane.hidden = !ai;
    lifecyclePane.hidden = !ai;
    whatsNewPane.hidden = view !== 'whatsnew';
    aiLink.hidden = ai;
    aiLink.setAttribute('aria-expanded', String(ai));
    whatsNewLink.hidden = view === 'whatsnew';
    backLink.hidden = view === 'play';
    if (view === 'whatsnew') {
      markChangelogSeen(opts.storage);
      newDot.hidden = true;
    }
  }

  // ---- cold-start / live shard status pill ----
  const mountedAtMs = Date.now();
  const liveShardTextEl = el('span', {
    class: 'intro-live-pill__text num',
    attrs: { 'data-role': 'intro-live-shard' },
  });
  const liveShardPill = el('div', { class: 'intro-live-pill' }, [
    el('span', { class: 'intro-live-pill__dot', attrs: { 'aria-hidden': 'true' } }),
    liveShardTextEl,
  ]);
  const spinupBadge = el('span', {
    class: 'intro-spinup__badge num',
    attrs: { 'data-role': 'intro-spinup-badge' },
  });
  const spinupHeadline = el('span', {
    class: 'intro-spinup__headline',
    attrs: { 'data-role': 'intro-spinup-headline' },
  });
  const spinupQuip = el('p', {
    class: 'intro-spinup__quip',
    attrs: { 'data-role': 'intro-spinup-quip' },
  });
  const spinupBox = el(
    'aside',
    {
      class: 'intro-spinup',
      attrs: {
        id: 'introSpinup',
        'data-role': 'intro-spinup',
        'data-tone': 'waking',
        'aria-live': 'polite',
      },
    },
    [
      liveShardPill,
      el('div', { class: 'intro-spinup__top' }, [spinupBadge, spinupHeadline]),
      spinupQuip,
    ],
  );

  const syncSpinup = (): void => {
    const welcomed = Boolean(ctx.store.welcomed);
    const status = introSpinupStatus({
      welcomed,
      pendingDrive: Boolean(ctx.store.ui.pendingDrive),
      elapsedMs: Math.max(0, Date.now() - mountedAtMs),
      siteId: ctx.store.siteId,
    });
    const liveLabel = introLiveShardText(
      ctx.store.siteId,
      ctx.store.world?.vehicles?.length ?? 0,
      welcomed,
    );
    if (spinupBox.dataset.tone !== status.tone) {
      spinupBox.dataset.tone = status.tone;
    }
    if (liveShardTextEl.textContent !== liveLabel) {
      liveShardTextEl.textContent = liveLabel;
    }
    if (spinupBadge.textContent !== status.badge) {
      spinupBadge.textContent = status.badge;
    }
    if (spinupHeadline.textContent !== status.headline) {
      spinupHeadline.textContent = status.headline;
    }
    if (spinupQuip.textContent !== status.quip) {
      spinupQuip.textContent = status.quip;
    }
  };
  syncSpinup();

  // ---- footer: callsign + powered-by credit + CTA ----
  const davenporterLink = el(
    'a',
    {
      class: 'intro-powered-link',
      attrs: {
        href: 'https://davenporter.com',
        target: '_blank',
        rel: 'noopener noreferrer',
        'aria-label': 'Powered by Davenporter',
        title: 'Visit Davenporter (davenporter.com)',
      },
    },
    ['Powered by ', el('strong', { text: 'Davenporter' }), ' ↗'],
  );
  const footer = el('form', { class: 'intro-footer' }, [
    el('div', { class: 'intro-callsign-box' }, [
      el('span', { class: 'muted', text: 'You are' }),
      assignedBadge,
      davenporterLink,
    ]),
    el('div', { class: 'intro-footer__ctas' }, [trialsLink, startBtn]),
  ]);
  footer.addEventListener('submit', (ev) => {
    ev.preventDefault();
    tryEnterFloor();
  });

  const card = el(
    'div',
    {
      class: 'hud help-card intro-modal intro-main intro-title-stage',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'helpTitle' },
    },
    [
      el('header', { class: 'intro-head intro-hero' }, [
        el('img', {
          class: 'intro-logo-banner',
          attrs: {
            src: '/assets/freightfloor-logo.svg',
            alt: 'Freight Floor — Stack pallets. Drift aisles. Out-ship the bots.',
            width: '560',
            height: '136',
          },
        }),
        el('h2', { class: 'sr-only', text: 'Freight Floor', attrs: { id: 'helpTitle' } }),
        el('p', {
          class: 'intro-hero-tagline',
          text: 'Stack pallets. Drift aisles. Out-ship the bots.',
          attrs: { 'data-role': 'intro-hero-tagline' },
        }),
        spinupBox,
        el(
          'a',
          {
            class: 'intro-github-link',
            attrs: {
              href: 'https://github.com/davenportjw/freightfloor',
              target: '_blank',
              rel: 'noopener noreferrer',
              'aria-label': 'View source on GitHub',
              title: 'View source on GitHub',
            },
          },
          [
            svgEl('svg', { viewBox: '0 0 16 16', width: '18', height: '18', 'aria-hidden': 'true' }, [
              svgEl('path', {
                fill: 'currentColor',
                d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z',
              }),
            ]),
          ],
        ),
      ]),
      el('div', { class: 'intro-tabs', attrs: { 'aria-label': 'Intro sections' } }, [
        controlsToggleBtn,
        aiLink,
        whatsNewLink,
        backLink,
      ]),
      // Only the body scrolls: the hero emblem, tabs, and PLAY footer stay pinned.
      el('div', { class: 'intro-body' }, [playPane, aiPane, lifecyclePane, whatsNewPane]),
      footer,
    ],
  );

  overlay.replaceChildren(card);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) tryEnterFloor();
  });

  const focusTrap = createFocusTrap(overlay as unknown as TrapContainer<HTMLElement>);

  return {
    switchTab,
    start: tryEnterFloor,
    update() {
      syncRackLiftHelp(ctx.store.isRackLiftEnabled(), isTouchControlsEnvironment(opts.isMobile));
      syncDriveCameraHelp();
      syncChaseViewHelp();
      syncCabViewHelp();
      syncViewPill();
      syncSoundHelp();
      syncChassisHelp();
      syncDailyHelp();
      modePicker.update({
        activeMode: resolveActiveGameMode(),
        weeklyLabel: ctx.store.weeklyTrial?.label,
      });
      syncSpinup();
      const pending = Boolean(ctx.store.ui.pendingDrive);
      const label = introPlayLabel(pending);
      if (startBtn.textContent !== label) startBtn.textContent = label;
      startBtn.setAttribute('aria-busy', String(pending));
      const open = ctx.store.ui.helpOpen;
      const current = ctx.store.you?.name || opts.getCallsign?.() || 'Assigning…';
      if (assignedBadge.textContent !== current) {
        assignedBadge.textContent = current;
      }
      if (overlay.hidden === !open) return;
      overlay.hidden = !open;
      // Trap Tab inside the dialog while open; return focus to where it was on close.
      if (open) focusTrap.activate(startBtn);
      else focusTrap.deactivate();
    },
  };
}
