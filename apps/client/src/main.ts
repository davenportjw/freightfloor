/**
 * Warehouse client entry: wires the store (state.ts), lobby/socket (net.ts), driving input
 * (input.ts), the canvas renderer (renderer.ts) and the HUD modules (src/ui/**).
 *
 * Everything shown comes from the live site. When a call fails the real error is surfaced
 * (alert line / floor feed / connection pill); nothing is simulated locally.
 */
import {
  COOP_MUTATOR_IDS,
  FORKLIFT_CLASSES,
  getCanonicalBaseSiteId,
  isTimedRun,
  RUN_MODES,
  type AgentDirective,
  type ClientMessage,
  type CommanderTruckSpec,
  type CoopMutatorId,
  type ForkliftClass,
  type HeatPhase,
  type RunMode,
  type ServerMessage,
  type SiteId,
} from '@warehouse/protocol';
import {
  blitzLeaderboard,
  dayIndex,
  shiftIndex,
  type Vehicle,
} from '@warehouse/sim';
import { DailyGhostRecorder } from './dailyGhostRecorder.js';
import { InputController } from './input.js';
import {
  createHeatRoom,
  fetchCommanderLeaderboard,
  fetchDaily,
  fetchDailyGhosts,
  fetchHeatRoom,
  fetchNetwork,
  fetchProfileCosmetics,
  fetchWeeklyTrial,
  isStaleJoin,
  NetClient,
  type NetStatus,
} from './net.js';
import { guardedFrame } from './frameLoop.js';
import { NetworkPoller } from './networkPoller.js';
import { blocksDriving } from './ui/modal.js';
import { WarehouseRenderer, type RenderGhost } from './renderer.js';
import { PresentationState } from './render/presentationState.js';
import { Soundscape } from './audio/soundscape.js';
import type { UnifiedWebGLRenderer } from './webgl/unifiedRenderer.js';
import { DailyGhostVisual, GhostPlanner, ghostPolyline, ghostTarget } from './render/ghost.js';
import {
  ClientStore,
  nextRunDisplayName,
  parseRunDisplayName,
  selectRunEndRankStats,
  type CameraViewMode,
  type RunEndSummary,
} from './state.js';
import { createSessionActions } from './sessionActions.js';
import { createWsMessageRouter } from './wsRouter.js';
import { createDailyGhostPill, dailyOf, recordDailyBest } from './ui/daily.js';
import { mountA2ui } from './ui/a2ui.js';
import { formatDirectiveSummary, mountAgentDesigner, type AgentDesignerModule } from './ui/agentDesigner.js';
import { mountCommanderHud } from './ui/commanderHud.js';
import { filterCoopWaveForPlayer, mountCoopHud } from './ui/coopHud.js';
import { mountHeatLobbyModal, mountHeatTicker, parseRoomCodeInput } from './ui/heatLobby.js';
import { offerKey } from './ui/cards.js';
import { mountChat } from './ui/chat.js';
import type { Actions, UiCtx, UiModule } from './ui/context.js';
import { mountContractPick, pickKeep, pickToggle } from './ui/contractPick.js';
import { mountContracts } from './ui/contracts.js';
import { mountDash } from './ui/dash.js';
import { byId } from './ui/dom.js';
import { mountDrawer } from './ui/drawer.js';
import { mountFloorOrders } from './ui/floorOrders.js';
import { FEED_MAX, mountFloorView } from './ui/floorView.js';
import { mountHelp, shouldShowHelpOnBoot } from './ui/help.js';
import { isTypingTarget, resolveHotkey, type HotkeyAction } from './ui/hotkeys.js';
import { mountInspector } from './ui/inspector.js';
import { mountLeaderboardModal } from './ui/leaderboardModal.js';
import { mountFlyouts, mountMenu } from './ui/menu.js';
import { mountObjective } from './ui/objective.js';
import { mountRunCapsule } from './ui/runCapsule.js';
import { mountRunEnd } from './ui/runEnd.js';
import { autoKeepIds, isDriveFirstRun, readRunsDone, recordFinishedRun } from './ui/runOne.js';
import { buildAiRecap, createRunAiLog } from './ui/aiInsight.js';
import { mountShieldCard } from './ui/shieldCard.js';
import { mountStandings } from './ui/standings.js';
import { mountTeamStandings } from './ui/teamStandings.js';
import { mountTouchControls } from './ui/touchControls.js';
import { mountWardrobeModal } from './ui/wardrobe.js';
import { RackLiftController } from './ui/rackLiftMinigame.js';
import {
  noticeAlert,
  noticeText,
  noticeTone,
  ORDER_NOTE_MS,
  pushFeedNote,
  routeNotice,
  type NoticeKind,
} from './ui/notify.js';
import { isResumeCode, loadResumeCode, saveResumeCode } from './resumeCode.js';
import { adoptRawClientId, isPublicId } from './identity.js';
import {
  Analytics,
  eventForClientMessage,
  fetchAnalyticsConfig,
  joinEvent,
  returnVisitEvent,
  runEndEvents,
  runStartEvent,
} from './analytics.js';
import { recordLocalVisit } from './visits.js';
import {
  getWebMcpActionBridge,
  registerWebMcpTools,
  setWebMcpActionBridge,
  type WebMcpActionBridge,
  type WebMcpActionResult,
  type WebMcpFareOptionSummary,
  type WebMcpSessionState,
  type WebMcpVehicleSummary,
} from './webmcp.js';

// Re-exported for the existing test suite (test/client.test.ts).
export { applyQuantisedDelta, formatRunDisplayName, nextRunDisplayName, parseRunDisplayName } from './state.js';
export { reconcilePredictedVehicle } from './input.js';

export const CLIENT_VERSION = 1;

/** Parse an optional `?room=XXXX` query parameter into a normalized Blitz Heat room code. */
export function parseBootRoomCode(search?: string): string | null {
  try {
    const raw =
      search !== undefined
        ? search
        : typeof window !== 'undefined' && window.location
          ? window.location.search
          : '';
    if (!raw) return null;
    const param = new URLSearchParams(raw).get('room');
    return param ? parseRoomCodeInput(param) : null;
  } catch {
    return null;
  }
}

function applyUnifiedViewMode(engine: UnifiedWebGLRenderer, mode: CameraViewMode, nowMs: number): void {
  if (engine.getViewMode() !== mode) {
    engine.setViewMode(mode, nowMs);
  }
}

function applyUnifiedVisualSettings(
  engine: UnifiedWebGLRenderer | null,
  settings: {
    shiftLighting: boolean;
    visualFx: boolean;
    postFx: boolean;
    graphicsQuality: 'low' | 'medium' | 'high' | 'ultra';
  },
): void {
  if (!engine) return;
  engine.setVisualSettings(settings);
}

const DISPLAY_NAME_REGEX = /^[A-Za-z0-9 _.-]{2,18}$/;
export const DISPLAY_NAME_KEY = 'warehouse_display_name';
export const CLIENT_ID_KEY = 'warehouse_client_id';
export const NETWORK_POLL_MS = 5_000;
/** Daily leaderboard refresh cadence while the intro or a Daily run is in view. */
export const DAILY_POLL_MS = 60_000;
/** Minimum gap between non-forced Daily leaderboard fetches. */
export const DAILY_MIN_REFETCH_MS = 10_000;
/** Delay before re-reading the board after a Daily run ends (the site's write must land first). */
export const DAILY_AFTER_RUN_MS = 2_500;
const UI_TICK_MS = 250;

/** 2..18 chars of letters, digits, space, `_`, `.`, `-` (the lobby accepts 2..20). */
export function validateClientDisplayName(raw: string): {
  ok: boolean;
  name: string;
  error?: string;
} {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { ok: false, name: '', error: 'Display name cannot be empty.' };
  }
  if (trimmed.length < 2) {
    return { ok: false, name: '', error: 'Display name must be at least 2 characters.' };
  }
  if (trimmed.length > 18) {
    return { ok: false, name: '', error: 'Display name must be at most 18 characters.' };
  }
  if (!DISPLAY_NAME_REGEX.test(trimmed)) {
    return {
      ok: false,
      name: '',
      error: 'Only letters, numbers, spaces, _, ., and - are allowed.',
    };
  }
  return { ok: true, name: trimmed };
}

/** Safe element factory (textContent only — server strings are never parsed as HTML). */
export function createSafeElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** `localStorage`, or null where access throws (blocked storage / sandboxed iframes). */
function safeLocalStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    console.error(`Could not persist ${key}`, err);
  }
}

function loadClientId(): string {
  const existing = storageGet(CLIENT_ID_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID();
  storageSet(CLIENT_ID_KEY, id);
  return id;
}

export interface LiveWebMcpBridgeDeps {
  store: ClientStore;
  actions: Actions;
  /** Optional connection-readiness probe (defaults to `store.conn.status === 'open' && store.welcomed`). */
  isConnected?: () => boolean;
  /** Optional monotonic clock in ms for horn cooldown tracking (defaults to `() => performance.now()`). */
  now?: () => number;
}

const WEBMCP_HONK_COOLDOWN_MS = 2_000;
const WEBMCP_NOT_CONNECTED_ERROR =
  'Not connected to a Freight Floor warehouse shard; wait for the live session to connect.';

/**
 * Builds the live `WebMcpActionBridge` connecting WebMCP tools directly to the
 * active `ClientStore` and `Actions` created in `boot()`. Strictly rejects
 * disconnected or invalid actions with `{ ok: false, error }` and never fakes success.
 */
export function createLiveWebMcpBridge(deps: LiveWebMcpBridgeDeps): WebMcpActionBridge {
  const { store, actions } = deps;
  const checkConnected = deps.isConnected ?? (() => store.conn.status === 'open' && store.welcomed);
  const now = deps.now ?? (() => performance.now());
  let lastHonkAt = -Infinity;

  const requireConnected = (): WebMcpActionResult | null =>
    checkConnected() ? null : { ok: false, error: WEBMCP_NOT_CONNECTED_ERROR };

  const hasActiveCommander = (): boolean =>
    Boolean(store.commanderSquad?.active && !store.commanderSquad.finished);

  return {
    getSessionState(): WebMcpSessionState {
      if (!checkConnected()) {
        return {
          connected: false,
          siteId: store.siteId ?? null,
          callsign: store.you?.name ?? null,
          role: store.you?.role ?? null,
          hudMode: store.hudMode(),
          runMode: store.ui.runMode,
          chassis: store.chassis(),
          driving: false,
          vehicle: null,
          fareOffer: [],
          activeCrisis: null,
          coopWave: null,
          heatRoom: null,
          commanderSquad: null,
        };
      }

      const me = store.myVehicle();
      const driving = store.isDriving();
      const offer = store.myFareOffer();
      const activeCrisis =
        store.world.activeCrisis &&
        Number.isFinite(store.world.activeCrisis.endsAt) &&
        store.world.activeCrisis.endsAt > store.world.t
          ? store.world.activeCrisis
          : null;

      const vehicle: WebMcpVehicleSummary | null = me
        ? {
            id: me.id,
            chassis: me.chassis ?? store.chassis(),
            x: Math.round(me.px * 100) / 100,
            y: Math.round(me.py * 100) / 100,
            battery: Math.round(me.battery * 10) / 10,
            cargoCount: me.cargo.length,
            score: Math.round(me.sPts),
            runScore: me.runPts,
            combo: me.combo ?? 1,
            streak: me.streak ?? 0,
            autopilot: Boolean(me.autopilot),
            runMode: me.runMode,
            runTimeLeftSec:
              me.runEndsAt != null
                ? Math.max(0, Math.round((me.runEndsAt - store.world.t) * 10) / 10)
                : null,
          }
        : null;

      const fareOffer: WebMcpFareOptionSummary[] = (offer?.options ?? []).map((opt) => ({
        orderId: opt.orderId,
        value: opt.value,
        bay: opt.bay,
        ...(opt.parEmpty != null || opt.parLoaded != null
          ? { par: Math.round(((opt.parEmpty ?? 0) + (opt.parLoaded ?? 0)) * 10) / 10 }
          : {}),
        priority: opt.p0 ? 0 : 1,
        farClass: opt.farClass,
      }));

      return {
        connected: true,
        siteId: store.siteId ?? store.world.siteId ?? null,
        callsign: store.you?.name ?? null,
        role: store.you?.role ?? null,
        hudMode: store.hudMode(),
        runMode: me?.runMode ?? store.ui.runMode,
        chassis: me?.chassis ?? store.chassis(),
        driving,
        vehicle,
        fareOffer,
        activeCrisis,
        coopWave: store.coopWave ?? store.world.coopWave ?? null,
        heatRoom: store.heatRoom ?? null,
        commanderSquad: store.commanderSquad ?? null,
      };
    },

    switchGameMode(mode: RunMode): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!RUN_MODES.includes(mode)) {
        return { ok: false, error: `Unsupported game mode "${String(mode)}".` };
      }
      if (hasActiveCommander() && mode !== 'commander') {
        return {
          ok: false,
          error: 'Finish the active Shift Commander run before switching game modes.',
        };
      }
      if (mode === 'freerange') {
        actions.setRunMode('freerange');
        if (store.ui.helpOpen) {
          actions.startDriving?.();
        } else if (store.myVehicle()?.runFinished || store.evictedReason !== null) {
          actions.retryNewRun('freerange');
        } else if (!store.isDriving() && store.welcomed && store.you) {
          actions.driveFromFloor();
        }
        return { ok: true, mode };
      }
      if (actions.selectGameMode) {
        actions.selectGameMode(mode);
        return { ok: true, mode };
      }
      if (mode === 'blitz' || mode === 'daily') {
        actions.setRunMode(mode);
        return { ok: true, mode };
      }
      return { ok: false, error: `Game mode "${mode}" is unavailable in this session.` };
    },

    chooseOrder(orderId: number): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!Number.isInteger(orderId) || orderId < 0) {
        return { ok: false, error: 'orderId must be a non-negative integer.' };
      }
      if (!store.isDriving()) {
        return { ok: false, error: 'You must be driving a forklift to choose an order.' };
      }
      const offer = store.myFareOffer();
      if (!offer || offer.options.length === 0) {
        return { ok: false, error: 'No order-choice fare offer is currently open.' };
      }
      if (!offer.options.some((opt) => opt.orderId === orderId)) {
        const available = offer.options.map((opt) => opt.orderId).join(', ');
        return {
          ok: false,
          error: `Order #${orderId} is not in the current fare offer (available: ${available}).`,
        };
      }
      actions.chooseOrder(orderId);
      return { ok: true, orderId };
    },

    toggleCopilot(enabled?: boolean): WebMcpActionResult<{ enabled?: boolean }> {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return { ok: false, error: 'enabled must be a boolean when provided.' };
      }
      const me = store.isDriving() ? store.myVehicle() : null;
      if (!me) {
        return { ok: false, error: 'You must be driving a forklift to toggle Co-Pilot.' };
      }
      const next = typeof enabled === 'boolean' ? enabled : !store.isMyVehicleAutopilot();
      actions.setAutopilot(next, me.id);
      return { ok: true, enabled: next };
    },

    setChassis(chassis: ForkliftClass): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!FORKLIFT_CLASSES.includes(chassis)) {
        return { ok: false, error: `Invalid forklift chassis "${String(chassis)}".` };
      }
      const me = store.isDriving() ? store.myVehicle() : null;
      if (me) {
        const mode = me.runMode ?? store.ui.runMode ?? 'blitz';
        const lockedMidRun =
          isTimedRun(mode) &&
          (me.runStartedAt != null || me.runEndsAt != null || Boolean(me.runFinished));
        if (lockedMidRun) {
          return {
            ok: false,
            error:
              'chassis_locked_mid_run: Forklift chassis can only be changed before a timed run clock starts or in Free Range.',
          };
        }
        if (chassis === 'speedster' && me.cargo.length > 1) {
          return {
            ok: false,
            error: 'Drop cargo before switching to Speedster (max 1 pallet).',
          };
        }
      }
      if (!actions.setChassis) {
        return { ok: false, error: 'Chassis selection is unavailable in this session.' };
      }
      actions.setChassis(chassis);
      return { ok: true, chassis };
    },

    startCoopWave(): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (hasActiveCommander()) {
        return {
          ok: false,
          error: 'Cannot start Co-Op Waves while commanding an active Shift Commander squad.',
        };
      }
      if (!actions.startCoopWave) {
        return { ok: false, error: 'Co-Op Waves action is unavailable in this session.' };
      }
      actions.startCoopWave();
      const wave = store.coopWave ?? store.world.coopWave;
      return wave?.active ? { ok: true, wave: wave.wave } : { ok: true };
    },

    voteCoopPerk(mutator: CoopMutatorId): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!COOP_MUTATOR_IDS.includes(mutator)) {
        return { ok: false, error: `Invalid Co-Op perk mutator "${String(mutator)}".` };
      }
      const wave = store.coopWave ?? store.world.coopWave;
      if (!wave || !wave.active) {
        return { ok: false, error: 'No active Co-Op wave on this shard.' };
      }
      if (wave.intermissionEndsAt === null) {
        return { ok: false, error: 'Co-Op perk voting is only open during wave intermission.' };
      }
      if (!wave.voteOptions.includes(mutator)) {
        return {
          ok: false,
          error: `Perk "${mutator}" is not in the current vote options (${wave.voteOptions.join(', ')}).`,
        };
      }
      if (!actions.voteCoopPerk) {
        return { ok: false, error: 'Co-Op perk voting action is unavailable in this session.' };
      }
      actions.voteCoopPerk(mutator);
      return { ok: true, mutator };
    },

    startCommanderRun(trucks: CommanderTruckSpec[]): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!Array.isArray(trucks) || trucks.length !== 3) {
        return { ok: false, error: 'Shift Commander requires exactly 3 truck specs.' };
      }
      if (hasActiveCommander()) {
        return { ok: false, error: 'A Shift Commander run is already in progress.' };
      }
      if (!actions.startCommanderRun) {
        return { ok: false, error: 'Shift Commander action is unavailable in this session.' };
      }
      actions.startCommanderRun(trucks);
      return { ok: true, squadSize: trucks.length };
    },

    commandSquadTruck(vid: string, directive: AgentDirective): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      const squad = store.commanderSquad;
      if (!squad || !squad.active || squad.finished) {
        return { ok: false, error: 'No active Shift Commander squad to command.' };
      }
      if (!squad.squadVids.includes(vid)) {
        return {
          ok: false,
          error: `Vehicle "${vid}" is not in your active Shift Commander squad (${squad.squadVids.join(', ')}).`,
        };
      }
      if (!directive || typeof directive !== 'object' || Object.keys(directive).length === 0) {
        return { ok: false, error: 'Directive must include at least one field.' };
      }
      if (!actions.commanderOrder) {
        return { ok: false, error: 'Squad command action is unavailable in this session.' };
      }
      actions.commanderOrder(vid, directive);
      return { ok: true, vid, directive };
    },

    honk(): WebMcpActionResult {
      const disconnected = requireConnected();
      if (disconnected) return disconnected;
      if (!store.isDriving()) {
        return { ok: false, error: 'You must be driving a forklift to honk.' };
      }
      if (!actions.honk) {
        return { ok: false, error: 'Horn action is unavailable in this session.' };
      }
      const t = now();
      if (t - lastHonkAt < WEBMCP_HONK_COOLDOWN_MS) {
        return { ok: false, error: 'Horn is on cooldown; wait 2 seconds between honks.' };
      }
      actions.honk();
      lastHonkAt = t;
      return { ok: true };
    },
  };
}

function boot(webMcpController: AbortController | null = null): void {
  const store = new ClientStore();
  let clientId = loadClientId();
  let pendingRoomCode: string | null = parseBootRoomCode();
  const dailyGhostRecorder = new DailyGhostRecorder();
  const dailyGhostVisual = new DailyGhostVisual(store.ui.dailyGhostMode);
  let submittedDailyGhostKey = '';
  let lastHeatPhase: HeatPhase | null = null;
  let lastCommanderFinishedAt: number | null = null;
  let depletedRunVid: string | null = null;
  /** Finished vehicle we are replacing via retryNewRun; its results stay down until the new welcome. */
  let rejoinFinishedVid: string | null = null;
  let displayName: string | null = (() => {
    const saved = storageGet(DISPLAY_NAME_KEY);
    if (!saved || !validateClientDisplayName(saved).ok) return null;
    return saved;
  })();

  /** When we last sent a Floor order (manager op): an `error` right after it is that order's refusal. */
  let lastOrderAt: number | null = null;
  const canvas = byId<HTMLCanvasElement>('world');

  function safeStorage(): Storage | null {
    try {
      return localStorage;
    } catch {
      return null;
    }
  }

  function syncSiteTheme(): void {
    const canonical = getCanonicalBaseSiteId(store.world.siteId);
    if (document.body.dataset.site !== canonical) {
      document.body.dataset.site = canonical;
    }
  }

  // ---- analytics (GA4 key events; off unless the lobby sets GA_MEASUREMENT_ID) ----
  const analytics = new Analytics();
  void fetchAnalyticsConfig().then((id) => analytics.start(id));
  analytics.track(returnVisitEvent(recordLocalVisit(safeLocalStorage(), Date.now())));
  /** Last run (`vid:runStartedAt`) whose GA4 run-end events were sent. */
  let trackedRunEndKey = '';

  // ---- network ------------------------------------------------------------
  const net = new NetClient(
    () => ({
      name: displayName ?? undefined,
      clientId,
      runMode: store.ui.runMode,
      autoClaimSeat: store.autoClaimSeat,
    }),
    {
      onStatus: (s: NetStatus) => onNetStatus(s),
      onMessage: (m: ServerMessage) => onMessage(m),
      onQueueUpdate: (q) => store.setQueue(q),
      onSeatClaimed: (join) => {
        store.evictedReason = null;
        store.ui.runEnd = null;
        store.setQueue(null);
        notify('status', `Seat claimed on ${join.siteId.toUpperCase()}`, 'Taking the wheel of your assigned forklift.');
        analytics.track(joinEvent(join, 'queue'));
      },
      onJoined: (join) => {
        analytics.track(joinEvent(join, 'join'));
        if (join.name) {
          displayName = join.name;
          storageSet(DISPLAY_NAME_KEY, join.name);
        }
        // Only the lobby's JoinResponse.clientId may replace the stored raw clientId (never a
        // site-sent id such as welcome.you.clientId, which is a publicId).
        const adopted = adoptRawClientId(clientId, join.clientId);
        if (adopted !== clientId) {
          clientId = adopted;
          storageSet(CLIENT_ID_KEY, adopted);
        }
        store.publicId = isPublicId(join.publicId) ? join.publicId : null;
        // Human joins carry the player's resume code: keep it and show it as the "resume code".
        if (isResumeCode(join.resumeToken) && join.resumeToken !== store.resumeCode) {
          saveResumeCode(safeStorage(), join.resumeToken);
          store.resumeCode = join.resumeToken;
        }
        store.changed();
      },
      onQueueError: (message) => {
        // e.g. 503 queue_unavailable: a real error (polling keeps retrying), shown once per outage.
        if (message === store.queueError) return;
        store.queueError = message;
        if (message) notify('error', 'Waiting line unavailable', message);
        store.changed();
      },
      shouldPauseWhenHidden: () => !store.hasActiveTimedRun(),
    },
  );

  const send = (msg: ClientMessage, quiet = false): boolean => {
    const ok = net.send(msg);
    if (!ok && !quiet) notify('error', 'Not connected to the site.', store.conn.text || undefined);
    if (ok) analytics.track(eventForClientMessage(msg));
    return ok;
  };

  /** Deliver a client notice where ui/notify.ts routes it for the current HUD mode. */
  function notify(kind: NoticeKind, text: string, extra?: string): void {
    const now = Date.now();
    switch (routeNotice(kind, store.hudMode())) {
      case 'alert':
        store.ui.alert = noticeAlert(kind, noticeText(text, extra), now);
        break;
      case 'feed':
        store.ui.feedNotes = pushFeedNote(store.ui.feedNotes, { text: noticeText(text, extra), tone: noticeTone(kind), at: now }, FEED_MAX);
        break;
      case 'orderLine':
        store.ui.orderNote = { text, until: now + ORDER_NOTE_MS };
        break;
      case 'popup':
        presentation.pushCallout({ text, tone: kind === 'runSummary' ? 'good' : 'info' }, performance.now());
        break;
      default:
        // 'banner' is derived from state (floor banner); 'drop' shows nothing.
        return;
    }
    store.changed();
  }

  const input = new InputController(
    (m) => {
      const me = store.myVehicle();
      if (me) me.input = { ...me.input, boost: Boolean(m.boost) };
      net.send(m);
      updateUi();
    },
    () => store.isDriving(),
    () => store.isMyVehicleAutopilot(),
    () => {
      const me = store.myVehicle();
      if (me && me.autopilot) {
        me.autopilot = false;
        store.changed();
      }
    },
    () => store.isArcadeIsoSteerActive(),
  );

  // ---- shared presentation, soundscape, and renderers ----------------------
  const presentation = new PresentationState({
    visualSettings: {
      shiftLighting: store.isShiftLightingEnabled(),
      visualFx: store.isVisualFxEnabled(),
      postFx: store.isPostFxEnabled(),
      graphicsQuality: store.graphicsQuality(),
    },
  });
  const soundscape = new Soundscape({
    enabled: store.isSoundEnabled(),
    volume: store.soundVolume(),
  });
  const unlockSound = (): void => soundscape.unlock();
  window.addEventListener('pointerdown', unlockSound, { passive: true });
  window.addEventListener('keydown', unlockSound, { passive: true });

  const onSelectVehicle = (vid: string | null) => store.select(vid);
  const onClickTile = (x: number, y: number) => {
    send({ type: 'manager', op: 'cone', x, y });
  };
  // Right-click removes one of *my* cones (a left-click on any cone also toggles it off).
  const onRightClickTile = (x: number, y: number) => {
    const mine = store.floorOrdersNow()?.cones.mine ?? [];
    if (mine.includes(`${x},${y}`)) send({ type: 'manager', op: 'cone', x, y });
  };
  const onFollowLost = () => {
    if (store.ui.followVid === null) return;
    store.ui.followVid = null;
    store.changed();
  };

  // Lean Canvas2D renderer shares PresentationState: renders instant boot frames and serves
  // as automatic emergency fallback when ?gfx=2d is set or WebGL is unavailable.
  const renderer = new WarehouseRenderer({
    canvas,
    presentation,
    onSelectVehicle,
    onClickTile,
    onRightClickTile,
    onFollowLost,
  });

  // ---- actions & polling --------------------------------------------------
  const setSwitching = (s: ClientStore['network']['switching']): void => {
    store.network = { ...store.network, switching: s };
    store.changed();
  };

  // `/api/network`: one poller (hidden-tab pause, no overlapping requests, out-of-order drop).
  const poller = new NetworkPoller({
    fetchNetwork,
    onStart: () => {
      if (store.network.status === 'idle') store.network = { ...store.network, status: 'loading' };
    },
    apply: (res) => {
      store.network = res.ok
        ? {
            ...store.network,
            status: 'ok',
            error: null,
            sites: res.data.sites,
            leaderboard: res.data.leaderboard,
            updatedAt: Date.now(),
          }
        : { ...store.network, status: 'error', error: res.error };
      store.changed();
    },
    isHidden: () => document.hidden,
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (h) => window.clearInterval(h as number),
    intervalMs: NETWORK_POLL_MS,
  });
  const pollNetwork = (): Promise<void> => poller.poll();

  // Daily Shift leaderboard (`GET /api/daily`): fetched on welcome, when the Daily is picked,
  // after a Daily run ends, and every DAILY_POLL_MS while the intro or a Daily is in view.
  let dailyFetchedAt = 0;
  let dailyInFlight = false;
  function refreshDaily(force = false): void {
    const now = Date.now();
    if (dailyInFlight || (!force && now - dailyFetchedAt < DAILY_MIN_REFETCH_MS)) return;
    dailyInFlight = true;
    dailyFetchedAt = now;
    void fetchDaily(store.you?.clientId ?? null)
      .then((r) => {
        if (r.ok) {
          store.dailyBoard = r.data;
          store.changed();
        }
      })
      .finally(() => {
        dailyInFlight = false;
      });
  }
  setInterval(() => {
    if (document.hidden) return;
    if (store.ui.helpOpen || store.ui.runMode === 'daily' || store.ui.runEnd?.runMode === 'daily') {
      refreshDaily();
      if (store.ui.runMode === 'daily') refreshDailyGhosts();
    }
  }, DAILY_POLL_MS);
  if (!document.hidden) refreshDaily(true);

  // Daily Shift live ghost tracks (`GET /api/daily/ghosts`): real tracks only, zero fabrication.
  let dailyGhostsFetchedKey = '';
  let dailyGhostsFetchedAt = 0;
  let dailyGhostsInFlight = false;
  function refreshDailyGhosts(force = false): void {
    const key = dailyOf(store.myVehicle()).dayKey;
    const now = Date.now();
    if (
      dailyGhostsInFlight ||
      (!force && dailyGhostsFetchedKey === key && now - dailyGhostsFetchedAt < DAILY_MIN_REFETCH_MS)
    ) {
      return;
    }
    dailyGhostsInFlight = true;
    dailyGhostsFetchedKey = key;
    dailyGhostsFetchedAt = now;
    void fetchDailyGhosts(key, store.selfPublicId())
      .then((res) => {
        if (res.ok) {
          store.dailyGhosts = res.data;
          store.dailyGhostsError = null;
          dailyGhostVisual.setData(res.data);
        } else {
          store.dailyGhostsError = res.error;
        }
        store.changed();
      })
      .finally(() => {
        dailyGhostsInFlight = false;
      });
  }

  // Commander League leaderboard (`GET /api/commander/leaderboard`): real ranks for debrief modal.
  async function refreshCommanderLeaderboard(): Promise<void> {
    const res = await fetchCommanderLeaderboard({ limit: 50, siteId: store.siteId ?? undefined });
    if (res.ok) {
      store.commanderLeaderboard = res.data;
      store.changed();
    }
  }

  // Weekly Featured Floor Trial metadata (`GET /api/trials/weekly`) for Mode Picker badge.
  async function refreshWeeklyTrial(): Promise<void> {
    const res = await fetchWeeklyTrial();
    if (res.ok) {
      store.weeklyTrial = res.data;
      store.changed();
    }
  }

  async function connectAndJoinHeatRoom(targetSiteId: SiteId, roomCode: string): Promise<void> {
    store.ui.runMode = 'heat';
    store.ui.heatLobbyError = null;
    if (store.welcomed && store.siteId === targetSiteId) {
      actions.joinHeatRoom?.(roomCode);
      return;
    }
    pendingRoomCode = roomCode;
    try {
      await net.join(targetSiteId, { roomCode, runMode: 'heat', freshSocket: true });
    } catch (err) {
      if (isStaleJoin(err)) return;
      pendingRoomCode = null;
      store.ui.heatLobbyError = err instanceof Error ? err.message : String(err);
      store.changed();
    }
  }

  // Mastery Wardrobe profile fetch (`GET /api/profile/cosmetics?clientId=...`): surfaces real errors, never mocks unlocks.
  let cosmeticsSeq = 0;
  async function refreshCosmetics(): Promise<void> {
    const seq = ++cosmeticsSeq;
    store.cosmeticsProfile = {
      ...store.cosmeticsProfile,
      status: 'loading',
      error: null,
    };
    store.changed();
    const res = await fetchProfileCosmetics(clientId);
    if (seq !== cosmeticsSeq) return;
    if (res.ok) {
      store.cosmeticsProfile = {
        status: 'ok',
        error: null,
        data: res.data,
        updatedAt: Date.now(),
      };
    } else {
      store.cosmeticsProfile = {
        ...store.cosmeticsProfile,
        status: 'error',
        error: res.error,
      };
    }
    store.changed();
  }

  const rackLift = new RackLiftController();

  // ---- Unified 3D WebGL Engine (Iso + Chase + Cab + CameraMorph) -----------
  // Three.js + UnifiedWebGLRenderer stay in a lazy chunk for fast initial paint. Default is 3D
  // WebGL (unless `?gfx=2d`); Canvas2D handles boot frames and automatic fallback if WebGL fails.
  const preferWebGL = store.gfxOverride() !== '2d';
  let unified: UnifiedWebGLRenderer | null = null;
  let unifiedLoading = false;
  let unifiedFailed = false;
  let unifiedError = '';
  const activeCameraRenderer = () => (preferWebGL && unified ? unified : renderer);

  function ensureUnified(explicitCameraRequest = false): void {
    if (unified || unifiedLoading) return;
    if (unifiedFailed) {
      if (explicitCameraRequest && store.activeCameraViewMode() !== 'iso') {
        store.setCameraViewMode('iso');
        notify('error', '3D camera view unavailable on this device', unifiedError || 'WebGL unavailable');
      }
      return;
    }
    unifiedLoading = true;
    import('./webgl/unifiedRenderer.js')
      .then((m) => {
        const initMode = store.activeCameraViewMode();
        const engine = new m.UnifiedWebGLRenderer({
          container: canvas.parentElement ?? document.body,
          anchorCanvas: canvas,
          presentation,
          initialViewMode: initMode,
          visualSettings: {
            shiftLighting: store.isShiftLightingEnabled(),
            visualFx: store.isVisualFxEnabled(),
            postFx: store.isPostFxEnabled(),
            graphicsQuality: store.graphicsQuality(),
          },
          onSelectVehicle,
          onClickTile,
          onRightClickTile,
          onFollowLost,
        });
        applyUnifiedVisualSettings(engine, {
          shiftLighting: store.isShiftLightingEnabled(),
          visualFx: store.isVisualFxEnabled(),
          postFx: store.isPostFxEnabled(),
          graphicsQuality: store.graphicsQuality(),
        });
        applyUnifiedViewMode(engine, initMode, performance.now());
        const snap = renderer.cameraSnapshot();
        if (snap.x !== 0 || snap.y !== 0) {
          const w = store.world;
          engine.syncCameraFrom(snap, `${w.siteId}:${w.map.w}x${w.map.h}`);
        }
        if (store.ui.followVid) {
          engine.follow(store.ui.followVid);
        }
        unified = engine;
        if (preferWebGL) {
          canvas.style.display = 'none';
          engine.setVisible(true);
        } else {
          const use3dView = store.activeCameraViewMode() !== 'iso';
          engine.setVisible(use3dView);
          canvas.style.display = use3dView ? 'none' : 'block';
        }
      })
      .catch((err: unknown) => {
        unifiedFailed = true;
        unifiedError = err instanceof Error ? err.message : String(err);
        canvas.style.display = 'block';
        console.warn('Unified WebGL renderer unavailable; staying on Canvas2D fallback.', err);
        if (explicitCameraRequest || store.activeCameraViewMode() !== 'iso') {
          store.setCameraViewMode('iso');
          notify('error', '3D camera view unavailable on this device', unifiedError);
        }
      })
      .finally(() => {
        unifiedLoading = false;
      });
  }
  if (preferWebGL) ensureUnified(false);

  const actions = createSessionActions({
    store,
    net,
    input,
    rackLift,
    send,
    notify,
    setSwitching,
    zoomBy: (f) => activeCameraRenderer().zoomBy(f),
    fit: () => activeCameraRenderer().fit(),
    follow: (vid) => {
      renderer.follow(vid);
      unified?.follow(vid);
    },
    panTo: (x, y) => activeCameraRenderer().panTo(x, y),
    onSoundEnabledChange: (on) => {
      soundscape.setEnabled(on);
      if (on) soundscape.unlock();
    },
    onSoundVolumeChange: (v) => soundscape.setVolume(v),
    refreshCosmetics,
    onPreviewHorn: (hornId) => {
      if (store.isSoundEnabled()) {
        soundscape.unlock();
        soundscape.playHorn(hornId);
      } else {
        notify('hint', 'Turn Sound FX ON in Settings to preview horns.');
      }
    },
    pollNetwork,
    refreshDaily,
    refreshDailyGhosts,
    refreshCommanderLeaderboard,
    onDailyGhostModeChanged: (mode) => {
      dailyGhostVisual.setMode(mode);
    },
    switchHelpTab: (tab) => help.switchTab(tab),
    markIntroDismissedAutoKeep: () => {
      introDismissedAutoKeep = true;
    },
    maybeAutoKeep,
    checkRunEnd,
    updateUi,
    safeStorage,
    adoptClientId: (join) => {
      const adopted = adoptRawClientId(clientId, join.clientId);
      if (adopted !== clientId) {
        clientId = adopted;
        storageSet(CLIENT_ID_KEY, adopted);
      }
    },
    getDisplayName: () => displayName,
    setDisplayName: (name) => {
      displayName = name;
      storageSet(DISPLAY_NAME_KEY, name);
    },
    validateDisplayName: validateClientDisplayName,
    setLastOrderAt: (at) => {
      lastOrderAt = at;
    },
    setDepletedRunVid: (vid) => {
      depletedRunVid = vid;
    },
    setRejoinFinishedVid: (vid) => {
      rejoinFinishedVid = vid;
    },
  });

  // Wire live browser session into WebMCP interactive tools and detach cleanly on page unload.
  const webMcpBridge = createLiveWebMcpBridge({ store, actions });
  setWebMcpActionBridge(webMcpBridge);
  const detachWebMcp = (): void => {
    if (getWebMcpActionBridge() === webMcpBridge) {
      setWebMcpActionBridge(null);
    }
    webMcpController?.abort();
  };
  window.addEventListener('beforeunload', detachWebMcp);
  window.addEventListener('pagehide', (ev) => {
    if (!ev.persisted) detachWebMcp();
  });

  // ---- HUD ----------------------------------------------------------------
  // HUD v3: floating cards over a full-bleed canvas. DRIVE mode (holding a wheel) shows the
  // run capsule, objective, contracts and dash; FLOOR mode shows KPIs, the event feed,
  // Floor orders and the inspector. Sheets (contract pick, standings, results) sit over a scrim.
  const ctx: UiCtx = { store, actions };
  const scrim = byId('scrim');
  scrim.addEventListener('click', () => {
    const ov = store.activeOverlay();
    if (ov === 'standings' || ov === 'menu' || ov === 'chat') actions.setOverlay(null);
  });
  const flyouts = mountFlyouts(byId('flyout'), ctx);
  // 🛡 Model Armor shield card (created here so index.html stays untouched).
  const shieldEl = document.createElement('div');
  shieldEl.id = 'shieldCard';
  shieldEl.hidden = true;
  document.body.appendChild(shieldEl);
  const modules: UiModule[] = [
    mountRunCapsule(byId('run'), ctx),
    mountObjective(byId('objective'), byId('fare'), byId('alert'), byId('reloc'), ctx, (vid) =>
      formatDirectiveSummary(store.vehicle(vid)),
    ),
    mountContracts(byId('contracts'), ctx),
    mountDash(byId('dash'), ctx),
    mountChat(byId('chat'), ctx),
    mountFloorView(byId('kpis'), byId('floorBanner'), byId('feed'), ctx),
    mountFloorOrders(byId('orders'), byId('dispatchPop'), byId('coneHint'), byId('orderNote'), ctx),
    mountInspector(byId('inspector'), ctx),
    mountMenu(byId('menuBtn'), byId('menu'), ctx),
    mountTeamStandings(byId('standFly'), ctx),
    flyouts,
    mountContractPick(byId('pickSheet'), ctx),
    mountStandings(byId('standingsSheet'), ctx),
    mountRunEnd(byId('runEnd'), ctx),
    mountA2ui(byId('a2uiZone'), ctx),
    mountDrawer(byId('drawer'), ctx),
  ];
  const lbModalEl = document.getElementById('leaderboardModal');
  if (lbModalEl) modules.push(mountLeaderboardModal(lbModalEl, ctx));
  let agentDesigner: AgentDesignerModule | null = null;
  const agentDesignerEl = document.getElementById('agent-designer-modal');
  if (agentDesignerEl) {
    agentDesigner = mountAgentDesigner(agentDesignerEl, ctx);
    modules.push(agentDesigner);
  }
  const wardrobeEl = document.getElementById('wardrobeModal');
  if (wardrobeEl) modules.push(mountWardrobeModal(wardrobeEl, ctx));
  const touchControlsEl = document.getElementById('touchControls');
  if (touchControlsEl) {
    modules.push(mountTouchControls(touchControlsEl, ctx, () => Boolean(input.held.boost)));
  }

  // ---- Wave 2 Mode HUDs (Co-Op Waves, Daily Ghost Pill, Blitz Heats, Shift Commander) ----
  const coopHudEl = document.getElementById('coopHud');
  const coopHud = coopHudEl
    ? mountCoopHud(coopHudEl, {
        onVote: (mutator) => actions.voteCoopPerk?.(mutator),
        onStartCoop: () => actions.startCoopWave?.(),
        isBlocked: () => store.topLayer() !== null,
      })
    : null;
  if (coopHud && coopHudEl) {
    modules.push({
      update() {
        const myRunMode = store.myVehicle()?.runMode ?? store.ui.runMode;
        const inHeatRoom = Boolean(
          store.heatRoom &&
            (store.heatRoom.phase === 'lobby' ||
              store.heatRoom.phase === 'countdown' ||
              store.heatRoom.phase === 'live'),
        );
        const commanderActive = Boolean(store.commanderSquad?.active && !store.commanderSquad.finished);
        const visibleWave = filterCoopWaveForPlayer(
          store.coopWave ?? store.world.coopWave,
          store.world.t,
          { runMode: myRunMode, inHeatRoom, commanderActive },
        );
        coopHud.update(visibleWave, store.world.t);
        document.body.classList.toggle('coop-active', !coopHudEl.hidden);
        document.body.dataset.coopPhase = coopHudEl.getAttribute('data-coop-phase') ?? 'hidden';
      },
    });
  }

  const dailyGhostSlotEl = document.getElementById('dailyGhostSlot');
  if (dailyGhostSlotEl) {
    const ghostPill = createDailyGhostPill({
      onSelectMode: (mode) => actions.setDailyGhostMode?.(mode),
    });
    dailyGhostSlotEl.replaceChildren(ghostPill.el);
    modules.push({
      update() {
        const driving = store.hudMode() === 'driving';
        const me = driving ? store.myVehicle() : null;
        const ov = store.activeOverlay();
        const show = Boolean(me && me.runMode === 'daily' && ov !== 'results' && ov !== 'pick');
        dailyGhostSlotEl.hidden = !show;
        if (!show) return;
        const key = dailyOf(me).dayKey;
        ghostPill.update(store.ui.dailyGhostMode, store.dailyGhosts, key);
      },
    });
  }

  const heatLobbyEl = document.getElementById('heatLobbyModal');
  if (heatLobbyEl) {
    const heatLobby = mountHeatLobbyModal(heatLobbyEl, {
      onCreatePrivateRoom: async () => {
        store.ui.heatLobbyBusy = true;
        store.ui.heatLobbyError = null;
        store.changed();
        try {
          const res = await createHeatRoom({
            clientId,
            siteId: store.siteId ?? undefined,
            isPublic: false,
          });
          if (!res.ok) {
            store.ui.heatLobbyError = res.error;
            return;
          }
          await connectAndJoinHeatRoom(res.data.room.siteId, res.data.room.roomCode);
        } finally {
          store.ui.heatLobbyBusy = false;
          store.changed();
        }
      },
      onJoinPublicHeat: async () => {
        store.ui.heatLobbyBusy = true;
        store.ui.heatLobbyError = null;
        store.changed();
        try {
          const res = await createHeatRoom({
            clientId,
            siteId: store.siteId ?? undefined,
            isPublic: true,
          });
          if (!res.ok) {
            store.ui.heatLobbyError = res.error;
            return;
          }
          await connectAndJoinHeatRoom(res.data.room.siteId, res.data.room.roomCode);
        } finally {
          store.ui.heatLobbyBusy = false;
          store.changed();
        }
      },
      onJoinByCode: async (roomCode) => {
        store.ui.heatLobbyBusy = true;
        store.ui.heatLobbyError = null;
        store.changed();
        try {
          const res = await fetchHeatRoom(roomCode);
          if (!res.ok) {
            store.ui.heatLobbyError = res.error;
            return;
          }
          await connectAndJoinHeatRoom(res.data.room.siteId, res.data.room.roomCode);
        } finally {
          store.ui.heatLobbyBusy = false;
          store.changed();
        }
      },
      onStartHeat: (roomCode) => actions.startHeatRoom?.(roomCode),
      onLeaveRoom: () => actions.leaveHeatRoom?.(),
      onClose: () => actions.showHeatLobby?.(false),
    });
    modules.push({
      update() {
        heatLobby.update({
          open: store.ui.heatLobbyOpen,
          room: store.heatRoom,
          myPublicId: store.selfPublicId(),
          worldT: store.world.t,
          busy: store.ui.heatLobbyBusy,
          error: store.ui.heatLobbyError,
          shareOrigin: typeof window !== 'undefined' ? window.location.href : undefined,
        });
      },
    });
  }

  const heatTickerEl = document.getElementById('heatTicker');
  if (heatTickerEl) {
    const heatTicker = mountHeatTicker(heatTickerEl, {
      onOpenModal: () => actions.showHeatLobby?.(true),
    });
    modules.push({
      update() {
        heatTicker.update(store.heatRoom, store.selfPublicId(), store.world.t);
      },
    });
  }

  const commanderHudEl = document.getElementById('commanderHud');
  const commanderModalEl = document.getElementById('commanderModal');
  if (commanderHudEl && commanderModalEl) {
    const commanderHud = mountCommanderHud({
      modalRoot: commanderModalEl,
      stripRoot: commanderHudEl,
      agentDesigner,
      callbacks: {
        onStartRun: (trucks) => actions.startCommanderRun?.(trucks),
        onOrder: (vid, directive) => actions.commanderOrder?.(vid, directive),
        onFocusTruck: (vid) => {
          actions.select(vid);
          actions.follow(vid);
        },
        onQuickTune: (vid, veh) => {
          if (!agentDesigner) return;
          store.ui.agentDesignerOpen = true;
          agentDesigner.openForSquadTruck({
            vid,
            vehicle: veh,
            onOrder: (targetVid, directive) => actions.commanderOrder?.(targetVid, directive),
            onClose: () => {
              store.ui.agentDesignerOpen = false;
              store.changed();
            },
          });
          store.changed();
        },
        onCloseSetup: () => {
          store.ui.commanderSetupOpen = false;
          store.changed();
        },
        onDismissSummary: () => actions.dismissCommanderSummary?.(),
        onRunAgain: () => actions.showCommanderSetup?.(true),
      },
    });
    modules.push({
      update() {
        const myId = store.selfPublicId();
        const lb = store.commanderLeaderboard?.leaderboard ?? [];
        const myEntry = myId ? lb.find((e) => e.publicId === myId) : undefined;
        const leaderboardRank = myEntry?.rank ?? (myEntry ? lb.indexOf(myEntry) + 1 : null);
        commanderHud.update({
          setupOpen: store.ui.commanderSetupOpen,
          squad: store.commanderSquad,
          vehicles: store.world.vehicles,
          nowT: store.world.t,
          leaderboardRank,
          error: store.ui.commanderError,
          focusedVid: store.ui.followVid ?? store.selectedVid,
        });
        document.body.classList.toggle(
          'commander-active',
          Boolean(store.commanderSquad?.active && !store.commanderSquad.finished),
        );
      },
    });
  }

  modules.push(mountShieldCard(shieldEl, ctx));
  const help = mountHelp(byId('help'), ctx, {
    getCallsign: () => store.you?.name || displayName || 'Assigning…',
    storage: safeStorage(),
  });
  modules.push(help);

  function updateUi(): void {
    const mode = store.hudMode();
    const ov = store.activeOverlay();
    // Leaving floor mode drops floor-only state (cone placing, dispatch drawer, follow).
    if (mode === 'driving' && (store.coneMode || store.ui.dispatchOpen)) {
      store.coneMode = false;
      store.ui.dispatchOpen = false;
    }
    syncSiteTheme();
    const visSettings = {
      shiftLighting: store.isShiftLightingEnabled(),
      visualFx: store.isVisualFxEnabled(),
      postFx: store.isPostFxEnabled(),
      graphicsQuality: store.graphicsQuality(),
    };
    presentation.setVisualSettings(visSettings);
    applyUnifiedVisualSettings(unified, visSettings);
    document.body.dataset.mode = mode;
    document.body.dataset.hudStyle = store.hudStyle();
    document.body.classList.toggle('hud-minimal', store.ui.hudMinimal);
    input.syncSteerMode(performance.now());
    scrim.hidden = !(ov === 'pick' || ov === 'standings' || ov === 'results');
    canvas.classList.toggle('cone-mode', store.coneMode);
    for (const m of modules) {
      try {
        m.update();
      } catch (err) {
        console.error('HUD module update failed', err);
      }
    }
  }

  let uiQueued = false;
  store.subscribe(() => {
    if (uiQueued) return;
    uiQueued = true;
    requestAnimationFrame(() => {
      uiQueued = false;
      updateUi();
    });
  });
  setInterval(() => {
    // A Co-Pilot command that never got an echo/error must not leave the UI stuck "pending".
    if (store.expireAgentCommandPending(Date.now())) {
      notify('error', 'Co-Pilot did not answer (timed out)');
    }
    updateUi();
  }, UI_TICK_MS);

  // ---- server messages ----------------------------------------------------
  function onNetStatus(s: NetStatus): void {
    switch (s.kind) {
      case 'joining':
        store.setConn('connecting', 'Joining lobby…');
        break;
      case 'connecting':
        store.setConn('connecting', `Connecting to ${s.siteId.toUpperCase()}…`);
        break;
      case 'open':
        store.setConn('open');
        break;
      case 'retrying':
        input.reset();
        store.clearAgentCommandPending(); // the socket died: no echo is coming
        store.setConn('reconnecting', `Retrying in ${Math.ceil(s.inMs / 1000)}s · ${s.reason}`);
        break;
      case 'paused':
        input.reset();
        store.clearAgentCommandPending();
        store.setConn('idle', s.reason);
        if (typeof document === 'undefined' || !document.hidden) {
          notify('status', 'Connection paused', `${s.reason}. Click or press any key to reconnect.`);
        }
        break;
      default:
        store.setConn('idle');
    }
  }

  // ---- Run 1 drive-first onboarding + per-run AI log ---------------------------
  function currentRunNumber(): number {
    return parseRunDisplayName(store.you?.name || displayName || '').runNumber;
  }
  function refreshDriveFirst(): void {
    store.driveFirst = isDriveFirstRun({ runNumber: currentRunNumber(), runsDone: readRunsDone(safeStorage()) });
  }
  /** Run 1 (or immediately after dismissing the Intro modal): auto-keep one card instead of opening a second intro sheet. */
  let autoKeptKey: string | null = null;
  let introDismissedAutoKeep = false;
  function maybeAutoKeep(force = false): void {
    if ((!store.driveFirst && !force && !introDismissedAutoKeep) || store.hudMode() !== 'driving') return;
    const hand = store.myHand();
    const offer = hand?.offer;
    if (!hand || !offer?.length || hand.pick != null) return;
    const key = offerKey(offer);
    if (autoKeptKey === key) return;
    const ids = autoKeepIds(offer);
    if (!ids.length) return;
    autoKeptKey = key;
    introDismissedAutoKeep = false;
    store.ui.dealMinimizedKey = key;
    actions.keepCards(ids);
  }
  /** The per-run AI log (recap source); a new vehicle or run number starts a fresh one. */
  function runAiLog(): ReturnType<typeof createRunAiLog> | null {
    const me = store.isDriving() ? store.myVehicle() : null;
    if (!me) return store.runAiLog;
    const key = `${me.id}:${currentRunNumber()}`;
    if (store.runAiLog?.runKey !== key) {
      store.runAiLog = createRunAiLog(key);
      store.ui.coachFare = null;
    }
    return store.runAiLog;
  }
  /** Track order ids offered to / carried by me this run (recap weights decisions touching them). */
  function noteMyOrders(): void {
    const log = runAiLog();
    const me = store.isDriving() ? store.myVehicle() : null;
    if (!log || !me || me.runFinished) return;
    for (const o of me.cargo ?? []) log.myOrderIds.add(String(o.id));
    for (const opt of store.myFareOffer()?.options ?? []) log.myOrderIds.add(String(opt.orderId));
  }
  /** Finished-run memory (localStorage) once per run: previous run's points for the headline. */
  const finishedRunPrev = new Map<string, number | null>();
  function lastRunPtsFor(key: string, pts: number): number | null {
    if (!finishedRunPrev.has(key)) {
      finishedRunPrev.set(key, recordFinishedRun(safeStorage(), pts));
      refreshDriveFirst();
    }
    return finishedRunPrev.get(key) ?? null;
  }

  /** Daily result per finished run (recorded once, so re-renders keep the "new best" flag). */
  const dailyResults = new Map<string, NonNullable<RunEndSummary['daily']>>();
  function dailyResult(runKey: string, me: Vehicle, pts: number): NonNullable<RunEndSummary['daily']> {
    const cached = dailyResults.get(runKey);
    if (cached) return cached;
    // The site writes the score when the run finishes; read the board back once it has landed.
    setTimeout(() => refreshDaily(true), DAILY_AFTER_RUN_MS);
    const info = dailyOf(me);
    const { best, isNew } = recordDailyBest(safeStorage(), info.dayKey, pts);
    const out = {
      dayKey: info.dayKey,
      number: info.number,
      label: info.modifier.label,
      blurb: info.modifier.blurb,
      best,
      isNewBest: isNew && pts > 0,
    };
    dailyResults.set(runKey, out);
    return out;
  }

  function checkRunEnd(): void {
    const me = store.myVehicle();
    if (!me || !store.isDriving()) return;
    const effectiveRunEnd =
      me.buzzerGraceUntil != null && me.runEndsAt != null
        ? Math.max(me.runEndsAt, me.buzzerGraceUntil)
        : me.runEndsAt;
    if (
      !me.runFinished &&
      isTimedRun(me.runMode) &&
      effectiveRunEnd != null &&
      store.world.t >= effectiveRunEnd
    ) {
      me.runFinished = true;
      me.speedNow = 0;
    }
    if (!me.runFinished) {
      if (depletedRunVid === me.id) depletedRunVid = null;
      return;
    }
    if (store.ui.helpOpen) {
      if (isTimedRun(me.runMode)) {
        store.ui.helpOpen = false;
      } else {
        return;
      }
    }
    // Replacing this finished run (Play again / Drive [F]): don't re-show its results meanwhile.
    if (rejoinFinishedVid === me.id) return;
    // Dismissed by the player: the drive bar's "Run over" strip stays up instead.
    if (store.ui.runEndDismissedVid === me.id) return;
    if (depletedRunVid === me.id && store.ui.runEnd) return;
    depletedRunVid = me.id;
    input.reset();
    const currentName = displayName || store.you?.name || me.driver || 'Swift-Pallet';
    const { baseName, runNumber } = parseRunDisplayName(currentName);
    const nextName = nextRunDisplayName(currentName);
    const deliveries = Math.max(me.runDeliveries ?? 0, me.deliveries ?? 0, me.sShipped ?? 0);
    const onTime = me.runOnTime ?? deliveries;
    const onTimePct = deliveries > 0 ? Math.min(100, Math.round((onTime / deliveries) * 100)) : 100;
    const elapsedMin = Math.max(1, (me.runEndsAt ?? store.world.t) - (me.runStartedAt ?? 0));
    const realMinutes = elapsedMin / 60;
    const ppm = Math.round((deliveries / Math.max(0.25, realMinutes)) * 10) / 10;
    const finalScore = Math.round(me.runPts ?? me.sPts);
    const runEndKey = `${me.id}:${me.runStartedAt ?? ''}`;
    const lastRunPts = lastRunPtsFor(runEndKey, finalScore);
    const recap = buildAiRecap(runAiLog(), (vid) => store.vehicle(vid)?.strategy);
    const incidents = me.runIncidents ?? me.incidents ?? 0;
    const bestStreak = Math.max(me.bestStreak ?? 0, me.streak ?? 0);

    const stats = selectRunEndRankStats(store.world, {
      vid: me.id,
      currentName,
      baseName,
      runNumber,
      finalScore,
      deliveries,
      ppm,
      onTimePct,
      bestStreak,
      incidents,
      runMode: me.runMode ?? store.ui.runMode,
    });

    // Results take the top layer: close any modal that would otherwise suspend the sheet.
    store.ui.agentDesignerOpen = false;
    store.ui.leaderboardModalOpen = false;
    store.ui.wardrobeOpen = false;
    store.ui.heatLobbyOpen = false;
    store.ui.commanderSetupOpen = false;
    const dailyMeta = me.runMode === 'daily' ? dailyResult(runEndKey, me, finalScore) : undefined;
    if (me.runMode === 'daily' && runEndKey !== submittedDailyGhostKey) {
      const rec = dailyGhostRecorder.finish(me, store.world.t);
      if (rec) {
        submittedDailyGhostKey = runEndKey;
        const prevBestScore = store.dailyGhosts?.myBest?.score ?? -1;
        if (dailyMeta?.isNewBest || prevBestScore < 0 || finalScore >= prevBestScore) {
          actions.submitDailyGhost?.(rec.dayKey, rec.track);
        }
      }
      setTimeout(() => refreshDailyGhosts(true), DAILY_AFTER_RUN_MS);
    }
    store.ui.runEnd = {
      playerName: currentName,
      runNumber,
      nextRunName: nextName,
      vehicleId: me.id,
      score: finalScore,
      deliveries,
      incidents,
      nearMisses: me.nearMisses ?? 0,
      nearMissStreak: me.nearMissStreak,
      rank: stats.rank,
      totalVehicles: stats.totalVehicles,
      humanRank: stats.humanRank,
      totalHumanRuns: stats.totalHumanRuns,
      shift: shiftIndex(store.world.t) + 1,
      day: dayIndex(store.world.t) + 1,
      bestStreak,
      onTimePct,
      ppm,
      runMode: me.runMode ?? store.ui.runMode,
      ...(dailyMeta ? { daily: dailyMeta } : {}),
      ...(me.runTape ? { tape: me.runTape } : {}),
      // The sim ends runs only on the Blitz clock (a flat battery just limps the forklift).
      reason: 'timer',
      comboBest: me.comboBest,
      fareTrips: me.fareTrips,
      speedyTrips: me.speedyTrips,
      cardsDone: (store.myHand()?.cards ?? []).filter((c) => c.status === 'done').length,
      previousRunPts: stats.previousRunPts,
      previousRunNumber: stats.previousRunNumber,
      bestRunPts: stats.bestRunPts,
      rivalNext: stats.rivalNext,
      aiBenchmark: stats.aiBenchmark,
      leaderboardRows: stats.leaderboardRows,
      lastRunPts,
      recap,
    };
    if (runEndKey !== trackedRunEndKey) {
      trackedRunEndKey = runEndKey;
      const runSummary = {
        runMode: me.runMode ?? store.ui.runMode,
        runNumber,
        score: finalScore,
        deliveries,
        onTimePct,
        humanRank: stats.humanRank,
        totalHumanRuns: stats.totalHumanRuns,
      };
      for (const ev of runEndEvents(runSummary, store.siteId)) analytics.track(ev);
    }
    // Drive: a world popup over the forklift (the results sheet has the details); Floor: the banner.
    notify('runSummary', `RUN OVER · ${finalScore} PTS`);
    store.changed();
  }

  /** Remember our leaderboard rank when a run starts (new vehicle or new `runStartedAt`). */
  let runStartKey = '';
  function noteRunStart(): void {
    const me = store.myVehicle();
    if (!me || me.runFinished || !store.isDriving()) return;
    const key = `${me.id}:${me.runStartedAt ?? ''}`;
    if (key === runStartKey) return;
    runStartKey = key;
    analytics.track(runStartEvent(me.runMode ?? store.ui.runMode, store.siteId));
    const idx = blitzLeaderboard(store.world).findIndex((r) => r.id === me.id);
    store.ui.runStartRank = idx >= 0 ? { vid: me.id, rank: idx + 1 } : null;
  }

  const onMessage = createWsMessageRouter({
    store,
    net,
    input,
    analytics,
    send,
    notify,
    setSwitching,
    clearFollow: () => {
      renderer.follow(null);
      unified?.follow(null);
    },
    pushCallout: (c, nowMs) => {
      presentation.pushCallout(c, nowMs);
    },
    pushBubble: (b, nowMs) => {
      presentation.pushBubble(b, nowMs);
    },
    onSimEvent: (ev, nowMs) => {
      const myVid = store.renderMyVid();
      presentation.onSimEvent(ev, store.world, myVid, nowMs, store.you?.clientId ?? null);
      soundscape.playEvent(ev, myVid);
    },
    getDisplayName: () => displayName,
    setDisplayName: (name) => {
      displayName = name;
      storageSet(DISPLAY_NAME_KEY, name);
    },
    getLastOrderAt: () => lastOrderAt,
    clearRejoinFinishedVid: () => {
      rejoinFinishedVid = null;
    },
    clearDepletedRunVid: () => {
      depletedRunVid = null;
    },
    refreshDriveFirst,
    refreshDaily,
    ensureTimedRunMode: () => {
      if (store.driveFirst && store.ui.runMode === 'freerange') actions.setRunMode('daily');
    },
    noteRunStart,
    noteMyOrders,
    maybeAutoKeep,
    checkRunEnd,
    startDrivingIfPending: () => {
      if (store.ui.pendingDrive && store.ui.helpOpen) actions.startDriving?.();
    },
    pollNetwork,
    getRunAiLog: runAiLog,
    onSiteChanged: () => syncSiteTheme(),
    onWelcome: () => {
      if (pendingRoomCode) {
        const code = pendingRoomCode;
        pendingRoomCode = null;
        store.ui.helpOpen = false;
        store.ui.heatLobbyOpen = true;
        actions.joinHeatRoom?.(code);
        store.changed();
      }
      if (store.ui.runMode === 'daily' || store.myVehicle()?.runMode === 'daily') {
        refreshDailyGhosts(true);
      }
    },
    onDelta: () => {
      const me = store.isDriving() ? store.myVehicle() : null;
      if (me && me.runMode === 'daily') {
        dailyGhostRecorder.sample(me, store.world.t);
      } else if (dailyGhostRecorder.active && (!me || me.runMode !== 'daily')) {
        dailyGhostRecorder.reset();
      }
      const heatPhase = store.heatRoom?.phase ?? null;
      if (heatPhase !== lastHeatPhase) {
        if (heatPhase === 'live' && store.ui.heatLobbyOpen) {
          store.ui.heatLobbyOpen = false;
          store.changed();
        } else if (heatPhase === 'podium' && lastHeatPhase === 'live') {
          store.ui.heatLobbyOpen = true;
          store.changed();
        }
        lastHeatPhase = heatPhase;
      }
      const sq = store.commanderSquad;
      if (sq?.finished && sq.runEndsAt !== lastCommanderFinishedAt) {
        lastCommanderFinishedAt = sq.runEndsAt;
        void refreshCommanderLeaderboard();
      }
    },
  });

  // ---- render loop --------------------------------------------------------
  let lastFrame = performance.now();
  let lastRackFlashUntil = 0;
  let lastSoundFork: number | null = null;
  let lastSoundForkVid: string | null = null;
  let lastSoundCargoCount: number | null = null;
  let lastSoundCargoVid: string | null = null;
  // No per-welcome refit: the renderer refits itself when the map (site or size) changes.
  const ghostPlanner = new GhostPlanner();
  /** Opt-in per-frame motion diagnostics (`?motionlog=1`): rendered pose, ack error, camera. */
  const motionLog: Array<Record<string, unknown>> | null = new URLSearchParams(location.search).has('motionlog')
    ? []
    : null;
  if (motionLog) (window as unknown as { __motion: typeof motionLog }).__motion = motionLog;
  /** Ghost planner path (sim findPath on our local World) to the highlighted option / guide target. */
  function ghostFor(me: Vehicle, pose: { x: number; y: number } | null): RenderGhost | null {
    const p = pose ?? { x: me.px, y: me.py };
    const target = ghostTarget(store.myFareOffer(), store.ui.fareSel, store.world.orders, store.myGuide());
    const path = ghostPlanner.plan(store.world, Math.floor(p.x), Math.floor(p.y), target, store.mapVersion);
    const points = ghostPolyline(p, path);
    if (!target || !points.length) return null;
    return { points, label: target.orderId != null ? `Ghost · #${target.orderId}` : 'Ghost' };
  }
  function frame(now: number): void {
    const elapsed = Math.min(250, now - lastFrame);
    lastFrame = now;
    const me = store.isDriving() ? store.myVehicle() : null;
    const effectiveRunEnd =
      me && me.buzzerGraceUntil != null && me.runEndsAt != null
        ? Math.max(me.runEndsAt, me.buzzerGraceUntil)
        : me?.runEndsAt;
    if (
      me &&
      isTimedRun(me.runMode) &&
      (me.runFinished || (effectiveRunEnd != null && store.world.t >= effectiveRunEnd)) &&
      !store.ui.runEnd &&
      store.ui.runEndDismissedVid !== me.id
    ) {
      checkRunEnd();
      updateUi();
    }
    const inputNow = performance.now();
    const predicting = Boolean(me && input.predicting(inputNow, me));
    if (me && predicting) input.predict(store.world, me, elapsed);
    input.tick(inputNow, document.hasFocus(), Boolean(me && Math.abs(me.speedNow) > 0.001));
    const wantViewMode = store.activeCameraViewMode();
    const nonIsoWanted = wantViewMode !== 'iso';
    const cabWanted = wantViewMode === 'cab';
    if (nonIsoWanted) ensureUnified(true);
    // Lift Mode: the player's toggle, or forced on in the cab. Ungraded sites → PRACTICE flashes.
    const rackLiftEnabled = store.isRackLiftActive();
    rackLift.practice = rackLiftEnabled && !store.isRackLiftGraded();
    rackLift.step(elapsed, store.world, me, rackLiftEnabled);

    // Strictly read-only procedural Web Audio hooks (muted by default; zero clock writes).
    const liftFlash = rackLift.lastFlash(now);
    if (liftFlash && liftFlash.untilMs !== lastRackFlashUntil) {
      lastRackFlashUntil = liftFlash.untilMs;
      soundscape.playRackLift(liftFlash.grade);
    }
    if (me) {
      const curFork = presentation.fork(me.id, me.fork);
      const forkRate =
        lastSoundFork !== null && lastSoundForkVid === me.id && elapsed > 0
          ? (curFork - lastSoundFork) / (elapsed / 1000)
          : 0;
      lastSoundFork = curFork;
      lastSoundForkVid = me.id;
      soundscape.updateMotion(Math.abs(me.speedNow), input.isBoostHeld(), forkRate, now);
      const cargoCount = me.cargo?.length ?? 0;
      if (lastSoundCargoVid === me.id && lastSoundCargoCount !== null && cargoCount !== lastSoundCargoCount) {
        soundscape.playPickDrop(cargoCount > lastSoundCargoCount ? 'pick' : 'drop');
      }
      lastSoundCargoVid = me.id;
      lastSoundCargoCount = cargoCount;
    } else {
      lastSoundFork = null;
      lastSoundForkVid = null;
      lastSoundCargoVid = null;
      lastSoundCargoCount = null;
      soundscape.updateMotion(0, false, 0, now);
    }

    const myPose = me && predicting ? input.visualPose(me) : null;
    const useUnified = Boolean(unified && (preferWebGL || nonIsoWanted));
    if (unified) {
      applyUnifiedViewMode(unified, wantViewMode, now);
      if (unified.isVisible() !== useUnified) unified.setVisible(useUnified);
      const wantCanvas2d = !useUnified;
      const canvasDisplay = wantCanvas2d ? 'block' : 'none';
      if (canvas.style.display !== canvasDisplay) canvas.style.display = canvasDisplay;
    }
    const useCab = Boolean(useUnified && cabWanted);
    const inDailyGhostRun = Boolean(
      me && me.runMode === 'daily' && me.runStartedAt != null && !me.runFinished,
    );
    const dailyGhostElapsedSec =
      inDailyGhostRun && me && me.runStartedAt != null
        ? Math.max(0, store.world.t - me.runStartedAt)
        : undefined;
    dailyGhostVisual.setMode(store.ui.dailyGhostMode);
    const renderOpts = {
      layers: store.layers,
      highlightStrategy: store.highlightStrategy,
      selectedVid: store.selectedVid,
      myVid: store.hudMode() === 'driving' ? store.renderMyVid() : null,
      coneMode: store.coneMode,
      overlays: store.overlays,
      guide: store.myGuide(),
      myPose,
      ghost: store.layers.ghost && me ? ghostFor(me, myPose) : null,
      myCones: store.coneMode ? (store.floorOrders?.cones.mine ?? []) : undefined,
      dispatchPreview: store.ui.dispatchOpen
        ? { sourceZone: store.ui.dispatchDraft.sourceZone, targetBay: store.ui.dispatchDraft.targetBay }
        : null,
      rackLiftEnabled,
      rackLift,
      driveCameraMode: store.driveCameraMode(),
    };
    if (useUnified && unified) {
      unified.render(
        store.world,
        {
          ...renderOpts,
          ...(inDailyGhostRun
            ? { dailyGhostVisual, dailyGhostElapsedSec }
            : {}),
        },
        now,
      );
    } else {
      renderer.render(
        store.world,
        {
          ...renderOpts,
          ...(inDailyGhostRun && dailyGhostElapsedSec !== undefined
            ? {
                worldFx: (pt) => {
                  dailyGhostVisual.drawOnPainter(pt, dailyGhostElapsedSec);
                },
              }
            : {}),
        },
        now,
      );
    }
    if (motionLog && me) {
      const cam = activeCameraRenderer().cameraSnapshot();
      const p = myPose ?? { x: me.px, y: me.py, a: me.angle };
      motionLog.push({
        t: now,
        el: elapsed,
        pred: predicting,
        x: p.x,
        y: p.y,
        a: p.a,
        ex: input.errorX,
        ey: input.errorY,
        ea: input.errorAngle,
        cx: cam.x,
        cy: cam.y,
        cr: cam.rot ?? 0,
        s: me.speedNow,
        rivals: useCab
          ? 0
          : [...activeCameraRenderer().renderedPoses()]
              .filter(([id]) => id !== me.id)
              .map(([id, rp]) => [id, Math.round(rp.x * 1e4) / 1e4, Math.round(rp.y * 1e4) / 1e4]),
      });
      if (motionLog.length > 20_000) motionLog.splice(0, 10_000);
    }
  }
  // try/finally around every frame: one bad frame logs (throttled) instead of killing the loop.
  guardedFrame(frame, {
    requestFrame: (cb) => requestAnimationFrame(cb),
    logError: (message, err) => console.error(message, err),
  }).start();

  // 10 Hz input scheduler (+ 2 s keepalive while focused so the 5 s server lease holds).
  setInterval(() => {
    const me = store.isDriving() ? store.myVehicle() : null;
    input.tick(performance.now(), document.hasFocus(), Boolean(me && Math.abs(me.speedNow) > 0.001));
  }, 100);

  // ---- keyboard / window --------------------------------------------------
  /** Floor-order hotkeys press the real button, so cooldown / disabled rules stay in one place. */
  function pressOrder(id: string): void {
    const b = document.querySelector<HTMLButtonElement>(`#orders [data-order="${id}"]`);
    if (!b || b.closest('[hidden]')) return;
    if (b.disabled) {
      if (b.title) notify('orderRefusal', b.title);
      return;
    }
    b.click();
  }

  function closeOverlay(): void {
    const ov = store.activeOverlay();
    if (ov === 'pick') {
      // Minimise the initial deal into the contracts card (it can be reopened from there).
      store.ui.dealMinimizedKey = offerKey(store.myHand()?.offer);
      store.changed();
      return;
    }
    if (ov === 'results') {
      actions.dismissRunEnd();
      return;
    }
    store.ui.overlay = null;
    store.ui.flyout = null;
    store.ui.dispatchOpen = false;
    store.changed();
  }

  function runHotkey(a: HotkeyAction): void {
    switch (a) {
      case 'handBack':
        actions.handBack();
        break;
      case 'toggleCopilot':
        actions.setAutopilot(!store.isMyVehicleAutopilot());
        break;
      case 'intro:start':
        if (store.ui.helpOpen) help.start();
        break;
      case 'closeAgentDesigner':
        agentDesigner?.clearSquadTarget();
        actions.showAgentDesigner(false);
        break;
      case 'closeHelp':
        actions.showHelp(false);
        break;
      case 'closeLeaderboardModal':
        actions.showLeaderboardModal(false);
        break;
      case 'closeWardrobe':
        actions.showWardrobe?.(false);
        break;
      case 'closeHeatLobby':
        actions.showHeatLobby?.(false);
        break;
      case 'closeCommanderModal':
        actions.closeCommanderModal?.();
        break;
      case 'closeOverlay':
        closeOverlay();
        break;
      case 'closeDrawer':
        actions.setDrawer(false);
        break;
      case 'exitCone':
        actions.setConeMode(false);
        break;
      case 'deselect':
        actions.select(null);
        break;
      case 'takeWheel':
        actions.takeWheel();
        break;
      case 'agentDesigner':
        if (store.ui.agentDesignerOpen) agentDesigner?.clearSquadTarget();
        actions.showAgentDesigner(!store.ui.agentDesignerOpen);
        break;
      case 'drawer':
        actions.setDrawer(!store.ui.drawerOpen);
        break;
      case 'leaderboardModal':
        actions.showLeaderboardModal(!store.ui.leaderboardModalOpen);
        break;
      case 'wardrobe':
        actions.showWardrobe?.(!store.ui.wardrobeOpen);
        break;
      case 'board':
        actions.setFlyout('board');
        break;
      case 'menu':
        actions.setOverlay(store.ui.overlay === 'menu' ? null : 'menu');
        break;
      case 'standings': {
        // Hold Tab: opens on keydown, the keyup handler closes it. Sheets (pick / results) win.
        const ov = store.activeOverlay();
        if (ov !== 'pick' && ov !== 'results' && ov !== 'standings') actions.setOverlay('standings');
        break;
      }
      case 'chat': {
        const ov = store.activeOverlay();
        if (ov === 'pick' || ov === 'results') break;
        actions.setOverlay('chat');
        break;
      }
      case 'hudMinimal':
        actions.toggleMinimal();
        break;
      case 'driveCamera':
        actions.toggleDriveCamera?.();
        break;
      case 'chaseView':
        actions.toggleChaseView?.();
        break;
      case 'cabView':
        actions.toggleCabView?.();
        break;
      case 'honk':
        actions.honk?.();
        break;
      case 'dailyGhost':
        actions.cycleDailyGhostMode?.();
        break;
      case 'drive':
        actions.driveFromFloor();
        break;
      case 'pick:1':
        pickToggle(ctx, 0);
        break;
      case 'pick:2':
        pickToggle(ctx, 1);
        break;
      case 'pick:3':
        pickToggle(ctx, 2);
        break;
      case 'pick:keep':
        if (store.activeOverlay() === 'pick') pickKeep(ctx);
        break;
      case 'results:again':
        // Only from the visible results sheet (never an invisible / suspended one).
        if (store.activeOverlay() === 'results') actions.retryNewRun(store.ui.runEnd?.runMode === 'daily' ? 'daily' : 'blitz');
        break;
      case 'closeDispatchersCall':
        store.dispatchersCall = null;
        store.changed();
        break;
      case 'closeA2ui':
        actions.dismissA2ui();
        break;
      case 'dispatch:send':
        actions.sendDispatch();
        break;
      case 'order:rush':
        pressOrder('rush');
        break;
      case 'order:p0':
        pressOrder('p0');
        break;
      case 'order:cones':
        pressOrder('cones');
        break;
      case 'order:dispatch':
        pressOrder('dispatch');
        break;
      case 'fare:cycle':
        actions.cycleFare();
        break;
      case 'fare:confirm': {
        const opt = store.highlightedFareOption();
        if (opt) actions.chooseOrder(opt.orderId);
        break;
      }
      case 'help':
        actions.showHelp(true);
        break;
    }
  }

  window.addEventListener('keydown', (ev) => {
    // Single modal policy (ui/modal.ts): one top layer gates the driving keys and every hotkey.
    const layer = store.topLayer();
    const drivingBlocked = blocksDriving(layer);
    const typing = isTypingTarget(ev.target);
    if (!typing && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      // A finished run freezes the car server-side; instead of silently ignoring
      // WASD, bring the run summary (Play again / Free roam) back up.
      if (
        !ev.repeat &&
        (!drivingBlocked || layer === 'results') &&
        store.isDriving() &&
        store.myVehicle()?.runFinished &&
        store.hudMode() === 'driving' &&
        /^(Key[WASD]|Arrow(Up|Down|Left|Right))$/.test(ev.code)
      ) {
        ev.preventDefault();
        if (!store.ui.runEnd) actions.showRunEnd();
        return;
      }
      // Blocking layers (intro, results, pick, Agent Designer, Leaderboard) swallow driving keys.
      if (!drivingBlocked && store.hudMode() === 'driving' && input.keyDown(ev, performance.now())) {
        ev.preventDefault();
        return;
      }
      if (!drivingBlocked && ev.code === 'KeyE' && store.isDriving() && store.hudMode() === 'driving') {
        ev.preventDefault();
        if (!ev.repeat) {
          if (actions.interactDown) actions.interactDown();
          else actions.interact();
        }
        return;
      }
    }
    const overlay = store.activeOverlay();
    const action = resolveHotkey(ev, {
      typing,
      canHandBack: store.canHandBack(),
      helpOpen: store.ui.helpOpen,
      agentDesignerOpen: store.ui.agentDesignerOpen,
      leaderboardModalOpen: store.ui.leaderboardModalOpen,
      wardrobeOpen: store.ui.wardrobeOpen,
      heatLobbyOpen: store.ui.heatLobbyOpen,
      commanderSetupOpen: store.isCommanderModalOpen(),
      drawerOpen: store.ui.drawerOpen,
      coneMode: store.coneMode,
      selectedVid: store.selectedVid,
      driving: store.hudMode() === 'driving',
      commanderActive: Boolean(store.commanderSquad?.active && !store.commanderSquad.finished),
      autopilot: store.isMyVehicleAutopilot(),
      fareOpen: store.myFareOffer() !== null,
      overlay,
      flyoutOpen: store.ui.flyout !== null,
      dispatchOpen: store.ui.dispatchOpen,
      dispatchersCallOpen: store.dispatchersCallVisible(),
      a2uiOpen: store.activeA2ui !== null,
    });
    if (!action) {
      // Keep Tab from moving focus around the page while the standings sheet is held open.
      if (ev.code === 'Tab' && !typing && overlay === 'standings') ev.preventDefault();
      return;
    }
    ev.preventDefault();
    runHotkey(action);
  });
  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Tab' && store.ui.overlay === 'standings') {
      ev.preventDefault();
      actions.setOverlay(null);
      return;
    }
    if (ev.code === 'KeyE' && store.isDriving() && store.hudMode() === 'driving') {
      ev.preventDefault();
      // Always release: a hold that started before a modal opened must not stick.
      actions.interactUp?.();
      return;
    }
    if (input.keyUp(ev, performance.now())) ev.preventDefault();
  });
  window.addEventListener('blur', () => {
    rackLift.cancel(store.myVehicle());
    input.blur(performance.now());
    if (store.ui.overlay === 'standings') actions.setOverlay(null);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      rackLift.cancel(store.myVehicle());
      input.blur(performance.now());
    } else {
      if (!store.dailyBoard) refreshDaily();
      if (!store.weeklyTrial) void refreshWeeklyTrial();
    }
    net.onVisibilityChange(document.hidden);
    poller.onVisibilityChange();
  });
  const resumeIfPaused = (): void => {
    if (!document.hidden && net.isPaused) net.resume();
  };
  window.addEventListener('pointerdown', resumeIfPaused, { passive: true });
  window.addEventListener('keydown', resumeIfPaused, { passive: true });
  window.addEventListener('resize', () => {
    renderer.resize();
    unified?.resize();
    for (const p of flyouts.panels) p.onViewportResize();
    help.update();
  });

  // ---- start --------------------------------------------------------------
  poller.start();
  store.resumeCode = loadResumeCode(safeStorage());
  if (!document.hidden) void refreshWeeklyTrial();
  if (pendingRoomCode) {
    store.ui.runMode = 'heat';
    store.ui.heatLobbyOpen = true;
    store.ui.helpOpen = false;
    updateUi();
    void net.connect(undefined, { roomCode: pendingRoomCode, runMode: 'heat' });
  } else {
    if (shouldShowHelpOnBoot(safeStorage())) store.ui.helpOpen = true;
    updateUi();
    void net.connect();
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && document.getElementById('world')) {
  const webMcpController = registerWebMcpTools();
  boot(webMcpController);
}
