/**
 * Shared leaf UI union, notification, overlay, and visual-preference types.
 *
 * Kept strictly free of internal imports so `ui/mode.ts`, `ui/modal.ts`,
 * `ui/notify.ts`, `ui/context.ts`, `ui/menu.ts`, and `state.ts` can all depend
 * on these types without forming circular import cycles.
 */

/** HUD v3 mode: driving a leased vehicle vs. spectating/managing the floor. */
export type HudMode = 'driving' | 'floor';

/** Explicit HUD overlays (results / contract pick are derived from game state, see ui/mode.ts). */
export type UiOverlay = 'chat' | 'standings' | 'menu';

/** Resolved top HUD overlay (derived sheets take priority over explicit overlays). */
export type ActiveOverlay = 'results' | 'pick' | UiOverlay | null;

/** Menu flyouts: each hosts one existing panel module (or the Layers / Settings / Modes list). */
export type FlyoutId = 'board' | 'fleet' | 'drivers' | 'value' | 'network' | 'layers' | 'settings' | 'modes';
export const FLYOUT_IDS: FlyoutId[] = ['board', 'fleet', 'drivers', 'value', 'network', 'layers', 'settings', 'modes'];

/** Single-modal priority layer (see ui/modal.ts). */
export type TopLayer =
  | 'intro'
  | 'results'
  | 'pick'
  | 'agentDesigner'
  | 'leaderboard'
  | 'wardrobe'
  | 'heatLobby'
  | 'commanderSetup'
  | 'dispatchersCall'
  | 'a2ui'
  | 'chat'
  | 'standings'
  | 'menu'
  | null;

export type DrawerTab = 'leaderboard' | 'value' | 'days' | 'events' | 'brain';
export const DRAWER_TABS: DrawerTab[] = ['leaderboard', 'value', 'days', 'events', 'brain'];

export type LeaderboardModalTab = 'all' | 'standings' | 'hall' | 'network' | 'silly';

export type NoticeRoute = 'popup' | 'alert' | 'feed' | 'orderLine' | 'banner' | 'drop';

/**
 * Client-side notice kinds (things that used to be toasts but are not sim events):
 * `error` server/network failure · `refusal` the server said no (commandEcho not executed, a
 * blocked pick) · `hint` you must do something · `orderRefusal` a Floor order was refused ·
 * `relocation` surge relocation offer · `status` informational (resumed, starting a run, sent)
 * · `runSummary` your own run-complete summary.
 */
export type NoticeKind =
  | 'error'
  | 'refusal'
  | 'hint'
  | 'orderRefusal'
  | 'relocation'
  | 'status'
  | 'runSummary';

export type AlertTone = 'bad' | 'warn';

export interface AlertState {
  text: string;
  tone: AlertTone;
  /** Wall-clock ms it was raised / expires. */
  at: number;
  until: number;
  /** Condition alerts (battery / spill) keep their category so the text can stay live. */
  cond?: string;
  /** Relocation alerts render Accept / dismiss buttons. */
  action?: 'relocation';
}

export interface FeedNote {
  text: string;
  tone: 'bad' | 'warn' | '';
  at: number;
}

/** 3-mode camera view (Iso orthographic, Chase 3rd-person follow, Cab first-person). */
export type CameraViewMode = 'iso' | 'chase' | 'cab';

/** Drive HUD layout style: uncluttered 'arcade' (default) vs full-telemetry 'dispatch'. */
export type HudStyle = 'arcade' | 'dispatch';

/** Optional URL query renderer override (`?gfx=2d` or `?gfx=3d`). */
export type GfxOverride = '2d' | '3d' | null;

/** 3D WebGL graphics quality preset (`low` | `medium` | `high` | `ultra`). */
export type GraphicsQuality = 'low' | 'medium' | 'high' | 'ultra';

/** User-configurable visuals & audio preferences persisted locally. */
export interface VisualPrefs {
  shiftLighting: boolean;
  visualFx: boolean;
  postFx: boolean;
  graphicsQuality: GraphicsQuality;
  soundEnabled: boolean;
  soundVolume: number;
  gfxOverride: GfxOverride;
}
