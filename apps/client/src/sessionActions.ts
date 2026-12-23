/**
 * Client HUD `Actions` factory extracted from `main.ts`.
 *
 * Bridges HUD modules (`src/ui/*`) to `ClientStore`, `NetClient`,
 * `InputController`, `RackLiftController`, and camera controls without
 * letting UI modules touch WebSocket transport directly.
 */
import type {
  AgentDirective,
  ClientMessage,
  CommanderTruckSpec,
  CoopMutatorId,
  CosmeticLoadout,
  ForkliftClass,
  SiteId,
} from '@warehouse/protocol';
import { flatPathFlag } from '@warehouse/sim';
import { cabTouchDirs } from './fpv/cabMath.js';
import type { InputController } from './input.js';
import { isStaleJoin, type NetClient } from './net.js';
import { dailyGhostModeLabel, type DailyGhostMode } from './render/ghost.js';
import type { RenderLayers } from './renderer.js';
import { resumeInputError, saveResumeCode } from './resumeCode.js';
import type { ClientStore } from './state.js';
import { nextRunDisplayName } from './state.js';
import { pickDriveTarget } from './ui/commandBar.js';
import type { Actions } from './ui/context.js';
import { todayDaily } from './ui/daily.js';
import { dcActionId, dcCanPick } from './ui/dispatchersCall.js';
import { cycleIndex } from './ui/fareChoice.js';
import { markHelpSeen, type IntroTab } from './ui/help.js';
import type { GameModeId } from './ui/modePicker.js';
import type { NoticeKind } from './ui/notify.js';
import { presenceView } from './ui/presence.js';
import type { RackLiftController } from './ui/rackLiftMinigame.js';

export interface SessionActionsDeps {
  store: ClientStore;
  net: Pick<NetClient, 'join' | 'connect' | 'resumeIdentity' | 'claimQueueSeat' | 'leaveQueue'> & {
    autoClaimSeat: boolean;
  };
  input: Pick<InputController, 'reset' | 'flush' | 'setBoost' | 'setTouchDirs' | 'releaseTouch'>;
  rackLift: RackLiftController;
  send: (msg: ClientMessage, quiet?: boolean) => boolean;
  notify: (kind: NoticeKind, text: string, extra?: string) => void;
  setSwitching: (s: ClientStore['network']['switching']) => void;
  zoomBy: (factor: number) => void;
  fit: () => void;
  follow: (vid: string | null) => void;
  panTo: (x: number, y: number) => void;
  pollNetwork: () => Promise<void>;
  refreshDaily: (force?: boolean) => void;
  switchHelpTab: (tab: IntroTab) => void;
  markIntroDismissedAutoKeep: () => void;
  maybeAutoKeep: (force?: boolean) => void;
  checkRunEnd: () => void;
  updateUi: () => void;
  safeStorage: () => Storage | null;
  adoptClientId: (join: { clientId?: unknown }) => void;
  getDisplayName: () => string | null;
  setDisplayName: (name: string) => void;
  validateDisplayName: (raw: string) => { ok: boolean; name: string; error?: string };
  setLastOrderAt: (at: number) => void;
  setDepletedRunVid: (vid: string | null) => void;
  setRejoinFinishedVid: (vid: string | null) => void;
  /** Optional hooks for Wave 3 Web Audio soundscape wiring. */
  onSoundEnabledChange?: (on: boolean) => void;
  onSoundVolumeChange?: (volume: number) => void;
  /** Optional Wardrobe profile refresh & local horn preview hooks. */
  refreshCosmetics?: () => Promise<void>;
  onPreviewHorn?: (hornId: string) => void;
  /** Optional Wave 2 mode refresh hooks. */
  refreshDailyGhosts?: (force?: boolean) => void;
  refreshCommanderLeaderboard?: () => Promise<void>;
  onDailyGhostModeChanged?: (mode: DailyGhostMode) => void;
}

export function createSessionActions(deps: SessionActionsDeps): Actions {
  const {
    store,
    net,
    input,
    rackLift,
    send,
    notify,
    setSwitching,
    zoomBy,
    fit,
    follow,
    panTo,
    pollNetwork,
    refreshDaily,
    switchHelpTab,
    markIntroDismissedAutoKeep,
    maybeAutoKeep,
    checkRunEnd,
    updateUi,
    safeStorage,
    adoptClientId,
    getDisplayName,
    setDisplayName,
    validateDisplayName,
    setLastOrderAt,
    setDepletedRunVid,
    setRejoinFinishedVid,
    onSoundEnabledChange,
    onSoundVolumeChange,
    refreshCosmetics,
    onPreviewHorn,
    refreshDailyGhosts,
    refreshCommanderLeaderboard,
    onDailyGhostModeChanged,
  } = deps;

  let lastHonkAt = -Infinity;
  const HONK_COOLDOWN_MS = 2_000;

  const actions: Actions = {
    select: (vid) => store.select(vid),
    takeWheel(vid) {
      if (store.commanderSquad?.active && !store.commanderSquad.finished) {
        notify('hint', 'Finish your Shift Commander run before driving a forklift.');
        return;
      }
      const id = vid ?? store.selectedVid;
      if (!id) return;
      if (store.vehicle(id)?.isCommanderSquad) {
        notify('hint', 'Squad trucks are directed via Quick Tune, not Take the Wheel.');
        return;
      }
      if (send({ type: 'takeWheel', vid: id })) store.select(id);
    },
    handBack() {
      if (!store.canHandBack()) return;
      rackLift.cancel(store.myVehicle());
      input.reset();
      send({ type: 'release' });
    },
    quickDrive() {
      if (store.isDriving()) return;
      const id = pickDriveTarget(store.world.vehicles, store.selectedVid, store.world.t);
      if (!id) {
        notify('hint', 'No AI vehicle is free to drive right now.');
        return;
      }
      actions.takeWheel(id);
    },
    interact(forkHeight?: number) {
      if (!store.isDriving()) return;
      // Sync the server to the predicted pose first, so it judges reach where the player sees the truck.
      input.flush(performance.now());
      send(forkHeight !== undefined ? { type: 'interact', forkHeight } : { type: 'interact' }, true);
    },
    interactDown() {
      if (!store.isDriving()) return;
      const me = store.myVehicle();
      if (!me || !store.isRackLiftActive()) {
        actions.interact();
        return;
      }
      const res = rackLift.onKeyDown(performance.now(), store.world, me, true);
      if (res.action === 'immediate') {
        actions.interact();
      } else if (res.action === 'commit') {
        actions.interact(res.forkHeight);
      }
    },
    interactUp() {
      if (!store.isDriving()) return;
      const me = store.myVehicle();
      if (!me || !store.isRackLiftActive()) return;
      // Pass the world so a hold-release commit detects an armed precision stop (Slide & Snatch).
      const res = rackLift.onKeyUp(performance.now(), me, store.world);
      if (res.action === 'tap') {
        // Quick tap: standard pickup/stow, one press.
        actions.interact();
      } else if (res.action === 'commit') {
        actions.interact(res.forkHeight);
      }
    },
    chooseOrder(orderId) {
      // Failures (governance_limit / choose_order_failed) come back as `error` → the alert line.
      if (store.myFareOffer()) send({ type: 'chooseOrder', orderId });
    },
    cycleFare() {
      const off = store.myFareOffer();
      if (!off) return;
      if (store.hudStyle() === 'arcade' && !store.ui.fareExpanded) {
        store.ui.fareExpanded = true;
      }
      store.ui.fareSel = cycleIndex(store.ui.fareSel, off.options.length);
      store.changed();
    },
    setConeMode(on) {
      store.coneMode = on;
      if (on) store.ui.dispatchOpen = false;
      store.changed();
    },
    toggleLayer(key: keyof RenderLayers) {
      store.layers = { ...store.layers, [key]: !store.layers[key] };
      if (key === 'traffic') {
        if (!store.layers.traffic) store.world.heat.fill(0);
        send({ type: 'layers', traffic: store.layers.traffic }, true);
      }
      store.changed();
    },
    zoomBy: (f) => zoomBy(f),
    fit: () => fit(),
    setDrawer(open, tab) {
      store.ui.drawerOpen = open;
      if (tab) store.ui.drawerTab = tab;
      store.changed();
    },
    showLeaderboardModal(open, tab) {
      store.ui.leaderboardModalOpen = open;
      if (tab) store.ui.leaderboardModalTab = tab;
      if (open) void pollNetwork();
      store.changed();
    },
    showHelp(open, tab) {
      const wasOpen = store.ui.helpOpen;
      store.ui.helpOpen = open;
      if (open && tab) switchHelpTab(tab);
      if (!open) {
        store.ui.pendingDrive = false;
        markHelpSeen(safeStorage());
        if (wasOpen) {
          markIntroDismissedAutoKeep();
          maybeAutoKeep(true);
        }
        checkRunEnd();
      }
      store.changed();
    },
    setBoost(on) {
      input.setBoost(on, performance.now());
    },
    setTouchDirs(dirs) {
      // Cab View: the camera turns with the truck, so the stick is throttle + steer (tank style).
      input.setTouchDirs(store.isCabViewActive() ? cabTouchDirs(dirs) : dirs, performance.now());
    },
    releaseTouch() {
      input.releaseTouch(performance.now());
    },
    setOverlay(overlay) {
      store.ui.overlay = overlay;
      if (overlay) {
        store.ui.flyout = null;
        store.ui.dispatchOpen = false;
      }
      store.changed();
    },
    setFlyout(id) {
      const next = id !== null && store.ui.flyout === id ? null : id;
      store.ui.flyout = next;
      if (next) {
        if (store.ui.overlay === 'menu') store.ui.overlay = null;
        store.ui.dispatchOpen = false;
        if (next === 'network' || next === 'drivers') void pollNetwork();
      }
      store.changed();
    },
    setDispatchOpen(open) {
      store.ui.dispatchOpen = open;
      if (open) {
        store.coneMode = false;
        store.ui.flyout = null;
        if (store.ui.overlay === 'menu') store.ui.overlay = null;
      }
      store.changed();
    },
    sendDispatch() {
      const d = store.ui.dispatchDraft;
      actions.dispatchRoute({
        sourceZone: d.sourceZone,
        targetBay: d.targetBay,
        count: d.count,
        priority: d.p0 ? 'p0' : undefined,
      });
      store.ui.dispatchOpen = false;
      store.changed();
    },
    setChatTarget(target) {
      store.ui.chatTarget = target;
      store.changed();
    },
    toggleMinimal() {
      store.cycleHudLayout();
    },
    toggleDriveCamera() {
      store.toggleDriveCameraMode();
    },
    setCameraViewMode(mode) {
      store.setCameraViewMode(mode);
      if (mode === 'cab' && store.hudMode() !== 'driving') {
        notify('hint', 'Cab View starts when you drive.');
      } else if (mode === 'chase' && store.hudMode() !== 'driving') {
        notify('hint', 'Chase Cam starts when you drive.');
      }
    },
    cycleCameraView() {
      const next = store.cycleCameraViewMode();
      if (next === 'cab' && store.hudMode() !== 'driving') {
        notify('hint', 'Cab View starts when you drive.');
      } else if (next === 'chase' && store.hudMode() !== 'driving') {
        notify('hint', 'Chase Cam starts when you drive.');
      }
    },
    toggleChaseView() {
      const on = store.toggleChaseView();
      if (on && store.hudMode() !== 'driving') {
        notify('hint', 'Chase Cam starts when you drive.');
      }
    },
    toggleCabView() {
      const on = store.toggleCabView();
      if (on && store.hudMode() !== 'driving') {
        notify('hint', 'Cab View starts when you drive.');
      }
    },
    setDriveCameraMode(mode) {
      store.setDriveCameraMode(mode);
    },
    setShiftLighting(on) {
      store.setShiftLighting(on);
    },
    setVisualFx(on) {
      store.setVisualFx(on);
    },
    setPostFx(on) {
      store.setPostFx(on);
    },
    setGraphicsQuality(quality) {
      store.setGraphicsQuality(quality);
    },
    setSoundEnabled(on) {
      store.setSoundEnabled(on);
      onSoundEnabledChange?.(store.isSoundEnabled());
    },
    setSoundVolume(volume) {
      store.setSoundVolume(volume);
      onSoundVolumeChange?.(store.soundVolume());
    },
    setChassis(chassis: ForkliftClass) {
      store.setChassis(chassis);
      if (store.welcomed) {
        send({ type: 'setChassis', chassis }, !store.isDriving());
      }
    },
    honk() {
      if (!store.isDriving()) return;
      const now = performance.now();
      if (now - lastHonkAt < HONK_COOLDOWN_MS) return;
      if (send({ type: 'honk' }, true)) {
        lastHonkAt = now;
      }
    },
    showWardrobe(open: boolean) {
      store.ui.wardrobeOpen = open;
      if (open) void refreshCosmetics?.();
      store.changed();
    },
    showHeatLobby(open: boolean) {
      store.ui.heatLobbyOpen = open;
      if (open) {
        store.ui.helpOpen = false;
        store.ui.overlay = null;
        store.ui.flyout = null;
        store.ui.commanderSetupOpen = false;
        store.ui.heatLobbyError = null;
      }
      store.changed();
    },
    showCommanderSetup(open: boolean) {
      store.ui.commanderSetupOpen = open;
      if (open) {
        store.ui.helpOpen = false;
        store.ui.overlay = null;
        store.ui.flyout = null;
        store.ui.heatLobbyOpen = false;
        store.ui.commanderError = null;
        void refreshCommanderLeaderboard?.();
      }
      store.changed();
    },
    dismissCommanderSummary() {
      if (store.commanderSquad) {
        store.ui.commanderSummaryDismissedAt = store.commanderSquad.runEndsAt;
      }
      store.changed();
    },
    closeCommanderModal() {
      if (store.ui.commanderSetupOpen) {
        store.ui.commanderSetupOpen = false;
      } else if (store.commanderSquad?.finished) {
        store.ui.commanderSummaryDismissedAt = store.commanderSquad.runEndsAt;
      }
      store.changed();
    },
    startCoopWave() {
      store.ui.runMode = 'coop';
      send({ type: 'startCoopWave' });
      store.changed();
    },
    voteCoopPerk(mutator: CoopMutatorId) {
      send({ type: 'voteCoopPerk', mutator });
    },
    joinHeatRoom(roomCode: string) {
      const clean = roomCode.trim().toUpperCase();
      if (!clean) return;
      store.ui.heatLobbyError = null;
      store.ui.runMode = 'heat';
      send({ type: 'joinHeatRoom', roomCode: clean });
      store.changed();
    },
    leaveHeatRoom() {
      send({ type: 'leaveHeatRoom' });
      store.heatRoom = null;
      store.ui.heatLobbyError = null;
      store.changed();
    },
    startHeatRoom(roomCode: string) {
      const clean = roomCode.trim().toUpperCase();
      if (!clean) return;
      store.ui.heatLobbyError = null;
      send({ type: 'startHeatRoom', roomCode: clean });
      store.changed();
    },
    startCommanderRun(trucks: CommanderTruckSpec[]) {
      store.ui.commanderError = null;
      store.ui.commanderSetupOpen = false;
      store.ui.commanderSummaryDismissedAt = null;
      store.ui.runMode = 'commander';
      rackLift.cancel(store.myVehicle());
      input.reset();
      send({ type: 'startCommanderRun', trucks });
      store.changed();
    },
    commanderOrder(vid: string, directive: AgentDirective) {
      send({ type: 'commanderOrder', vid, directive });
    },
    submitDailyGhost(dayKey: string, track: string) {
      send({ type: 'submitDailyGhost', dayKey, track }, true);
    },
    setDailyGhostMode(mode: DailyGhostMode) {
      store.setDailyGhostMode(mode);
      onDailyGhostModeChanged?.(mode);
    },
    cycleDailyGhostMode() {
      const next = store.cycleDailyGhostMode();
      onDailyGhostModeChanged?.(next);
      const inDaily = store.myVehicle()?.runMode === 'daily' || store.ui.runMode === 'daily';
      notify(
        'hint',
        inDaily
          ? `Daily Ghost: ${dailyGhostModeLabel(next)}`
          : `Daily Ghost set to ${dailyGhostModeLabel(next)} (shown during Daily Shift).`,
      );
    },
    selectGameMode(mode: GameModeId) {
      store.ui.overlay = null;
      store.ui.flyout = null;
      if (mode === 'trials') {
        if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
          window.location.assign('/trials.html');
        }
        return;
      }
      if (mode === 'heat') {
        markHelpSeen(safeStorage());
        actions.showHeatLobby?.(true);
        return;
      }
      if (mode === 'commander') {
        markHelpSeen(safeStorage());
        actions.showCommanderSetup?.(true);
        return;
      }
      if (mode === 'coop') {
        markHelpSeen(safeStorage());
        store.ui.helpOpen = false;
        store.ui.runMode = 'coop';
        if (!store.isDriving() && store.welcomed && store.you) {
          actions.driveFromFloor();
        }
        actions.startCoopWave?.();
        store.changed();
        return;
      }
      // 'blitz' or 'daily'
      actions.setRunMode(mode);
      if (mode === 'daily') {
        refreshDaily(true);
        refreshDailyGhosts?.(true);
      }
      if (store.ui.helpOpen) {
        actions.startDriving?.();
      } else if (store.myVehicle()?.runFinished || store.evictedReason !== null) {
        actions.retryNewRun(mode);
      } else if (!store.isDriving() && store.welcomed && store.you) {
        actions.driveFromFloor();
      }
    },
    refreshCosmetics() {
      void refreshCosmetics?.();
    },
    setCosmetics(cosmetics: CosmeticLoadout) {
      if (send({ type: 'setCosmetics', cosmetics })) {
        store.applyLocalCosmetics(cosmetics);
      }
    },
    previewHorn(hornId: string) {
      onPreviewHorn?.(hornId);
    },
    follow(vid) {
      store.ui.followVid = vid;
      follow(vid);
      store.changed();
    },
    panTo(x, y) {
      panTo(x, y);
    },
    startDriving() {
      markIntroDismissedAutoKeep();
      // Pressed before the welcome: keep the intro up ("Connecting…") and drive when it lands.
      if (!store.welcomed || !store.you) {
        store.ui.pendingDrive = true;
        store.changed();
        return;
      }
      actions.showHelp(false);
      // Drop the player straight into a forklift so WASD works immediately. If evicted while
      // reading the intro, driveFromFloor re-requests a fresh driver seat.
      if (store.evictedReason !== null) actions.driveFromFloor();
      else actions.quickDrive();
      maybeAutoKeep(true);
    },
    driveFromFloor() {
      if (store.commanderSquad?.active && !store.commanderSquad.finished) {
        notify('hint', 'Finish your Shift Commander run before driving a forklift.');
        return;
      }
      const pres = presenceView(store);
      if (
        store.myVehicle()?.runFinished ||
        store.evictedReason !== null ||
        store.you?.role === 'spectator' ||
        pres.full
      ) {
        actions.retryNewRun(store.ui.runMode);
      } else {
        actions.quickDrive();
      }
    },
    setHighlight(strat) {
      store.highlightStrategy = strat;
      store.changed();
    },
    vote: (level) => {
      send({ type: 'voteDifficulty', level });
    },
    keepCards: (ids) => {
      if (ids.length) send({ type: 'keepCards', ids });
    },
    manager: (op) => {
      if (send({ type: 'manager', op })) setLastOrderAt(Date.now());
    },
    dispatchRoute: (dispatch) => {
      if (send({ type: 'manager', op: 'dispatch', dispatch })) setLastOrderAt(Date.now());
    },
    openObjectives: () => {
      if (store.activeA2ui) {
        store.setA2ui(null);
        send({ type: 'a2uiAction', screenId: store.activeA2ui.screenId, actionId: 'dismiss' }, true);
      } else {
        send({ type: 'a2uiAction', screenId: 'open', actionId: 'open' });
      }
    },
    submitA2ui: (actionId, dispatch, managerOp) => {
      const screenId = store.activeA2ui?.screenId ?? 'a2ui';
      store.setA2ui(null);
      send({ type: 'a2uiAction', screenId, actionId, dispatch, managerOp });
    },
    pickDispatchersCall: (idx) => {
      const card = store.dispatchersCall;
      if (!card || !dcCanPick(card, Date.now())) return;
      if (send({ type: 'a2uiAction', screenId: card.minigame.id, actionId: dcActionId(idx) })) {
        store.dispatchersCall = { ...card, picked: idx };
        store.changed();
      }
    },
    setDispatchersCallPref: (on) => {
      store.setDispatchersCallPref(on);
      send({ type: 'dispatchersCallPref', enabled: on }, true);
    },
    dismissA2ui: () => {
      const screenId = store.activeA2ui?.screenId ?? 'a2ui';
      store.setA2ui(null);
      send({ type: 'a2uiAction', screenId, actionId: 'dismiss' }, true);
    },
    nlCommand: (text) => {
      if (send({ type: 'nlCommand', text })) notify('status', `Sent: “${text}”`);
    },
    showAgentDesigner(open) {
      store.ui.agentDesignerOpen = open;
      store.changed();
    },
    agentCommand(opts) {
      const targetVid = opts.vid ?? store.myVehicle()?.id ?? store.selectedVid ?? undefined;
      if (send({ type: 'agentCommand', vid: targetVid, directive: opts.directive, text: opts.text })) {
        store.markAgentCommandPending(Date.now());
        const v = targetVid ? store.vehicle(targetVid) : store.myVehicle();
        if (v && opts.directive) {
          if (typeof opts.directive.autopilot === 'boolean') {
            v.autopilot = opts.directive.autopilot;
            if (opts.directive.autopilot) input.reset();
          }
          if (opts.directive.strategy) v.strategy = opts.directive.strategy;
          if (opts.directive.tactics) {
            const patch = opts.directive.tactics;
            v.tactics = {
              ...v.tactics,
              ...patch,
              flatPath: patch.flatPath === undefined ? v.tactics.flatPath : flatPathFlag(patch.flatPath),
            };
          }
        }
        store.changed();
      }
    },
    setAutopilot(on, vid) {
      const targetVid = vid ?? store.myVehicle()?.id ?? store.selectedVid ?? undefined;
      if (!targetVid) return;
      actions.agentCommand({
        vid: targetVid,
        directive: { autopilot: on },
      });
    },
    switchSite(siteId: SiteId) {
      if (siteId === store.siteId) return;
      if (!send({ type: 'transferSite', siteId })) return;
      input.reset();
      setSwitching({ siteId, status: 'pending', message: `Switching to ${siteId.toUpperCase()}…` });
      net.join(siteId).catch((err: unknown) => {
        if (isStaleJoin(err)) return; // superseded by a newer join; that one owns the outcome
        setSwitching({ siteId, status: 'error', message: err instanceof Error ? err.message : String(err) });
        void net.connect(store.siteId ?? undefined);
      });
    },
    refreshNetwork: () => void pollNetwork(),
    async resumeCallsign(raw) {
      const trimmed = raw.trim();
      const inputErr = resumeInputError(trimmed);
      if (inputErr) return inputErr;
      store.ui.runEnd = null;
      setDepletedRunVid(null);
      input.reset();
      const join = await net.resumeIdentity(trimmed);
      if (!join.ok) {
        notify('error', 'Could not resume', join.message);
        return join.message;
      }
      if (join.resumeToken) {
        saveResumeCode(safeStorage(), join.resumeToken);
        store.resumeCode = join.resumeToken;
      }
      setDisplayName(join.name);
      adoptClientId(join);
      notify('status', `Resumed ${join.name}`, 'Your identity and lifetime stats have been restored.');
      void pollNetwork();
      store.changed();
      return null;
    },
    retryNewRun(mode) {
      const current = getDisplayName() || store.you?.name || 'Swift-Pallet';
      const nextName = nextRunDisplayName(current);
      const v = validateDisplayName(nextName);
      if (v.ok) {
        setDisplayName(v.name);
      }
      // The lobby join carries runMode (NetClient reads store.ui.runMode), so set it before re-joining.
      if (mode) store.ui.runMode = mode;
      store.ui.runEnd = null;
      store.evictedReason = null;
      // Leave runEndDismissedVid alone (Floor view stays Floor until the fresh run's welcome) and
      // block the finished car's results from re-popping while the rejoin is in flight.
      setRejoinFinishedVid(store.myVehicle()?.runFinished ? (store.myVehicle()?.id ?? null) : null);
      setDepletedRunVid(null);
      input.reset();
      // Drop any in-progress rack-lift and the last run's stale alert / order line.
      rackLift.cancel(store.myVehicle());
      store.ui.alert = null;
      store.ui.orderNote = null;
      const fullShard = presenceView(store).full;
      const activeName = getDisplayName();
      notify(
        'status',
        fullShard ? `Joining waiting line as ${activeName}…` : `Starting ${activeName}…`,
        fullShard
          ? 'All 32 driver slots are full; requesting a FIFO waiting-line seat.'
          : `Spawning a fresh vehicle with 100% battery${store.ui.runMode === 'freerange' ? ' in Free Range (no timer)' : store.ui.runMode === 'daily' ? ` for Daily Shift #${todayDaily().number}` : ' for a 3-minute Blitz'}.`,
      );
      store.changed();
      // A fresh socket + requeue: true so evicted / spectator players or full shards enter the FIFO line or get a fresh slot.
      net
        .join(store.siteId ?? undefined, undefined, store.ui.runMode, true, { requeue: true })
        .catch((err: unknown) => {
          if (isStaleJoin(err)) return;
          setRejoinFinishedVid(null);
          notify('error', 'Could not start new run', err instanceof Error ? err.message : String(err));
          void net.connect(store.siteId ?? undefined);
        });
    },
    claimQueueSeat() {
      void net.claimQueueSeat().then((ok) => {
        if (ok) {
          store.evictedReason = null;
          store.ui.runEnd = null;
          store.changed();
        }
      });
    },
    leaveQueue() {
      void net.leaveQueue();
    },
    toggleAutoClaimSeat() {
      store.autoClaimSeat = !store.autoClaimSeat;
      net.autoClaimSeat = store.autoClaimSeat;
      if (store.autoClaimSeat && store.queue?.state === 'ready') {
        void net.claimQueueSeat();
      }
      store.changed();
    },
    dismissRunEnd() {
      if (store.ui.runEnd) store.ui.runEndDismissedVid = store.ui.runEnd.vehicleId;
      store.ui.runEnd = null;
      store.changed();
    },
    showRunEnd() {
      store.ui.runEndDismissedVid = null;
      setDepletedRunVid(null);
      checkRunEnd();
    },
    setRunMode(mode) {
      store.ui.runMode = mode;
      if (mode === 'daily') {
        refreshDaily();
        refreshDailyGhosts?.();
      }
      const me = store.myVehicle();
      if (me) me.runMode = mode;
      send({ type: 'setRunMode', mode }, true);
      store.changed();
    },
    acceptRelocation(toSite: SiteId) {
      store.ui.relocationOffer = null;
      send({ type: 'acceptRelocation', toSite, targetSite: toSite });
      store.changed();
    },
    dismissRelocation() {
      store.ui.relocationOffer = null;
      store.changed();
    },
    notify: (kind, text, extra) => notify(kind, text, extra),
    refresh: () => updateUi(),
  };

  return actions;
}
