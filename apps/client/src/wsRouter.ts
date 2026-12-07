/**
 * WebSocket ServerMessage router for the FreightFloor client.
 *
 * Extracted from `main.ts` so message handling stays cleanly separated from
 * DOM wiring and the render loop, with explicit hooks (`onSimEvent`,
 * `onSiteChanged`) for presentation FX, audio soundscape, and site theming.
 */
import type { ClientMessage, ServerMessage, SiteId } from '@warehouse/protocol';
import type { SimEvent } from '@warehouse/sim';
import type { Analytics } from './analytics.js';
import { eventForServerMessage } from './analytics.js';
import type { InputController } from './input.js';
import type { NetClient } from './net.js';
import { calloutFor, rivalBubbleFor } from './render/fx.js';
import type { ClientStore } from './state.js';
import { isLeaseEvictionReason } from './state.js';
import {
  directiveEchoFrom,
  pushCapped,
  resolveDecisionVid,
  shieldCardFor,
  type RunAiLog,
} from './ui/aiInsight.js';
import { dcApplyReveal, isDispatchersCallScreen, newDispatchersCallCard } from './ui/dispatchersCall.js';
import {
  errorKind,
  eventCalloutFor,
  noticeAlert,
  ORDER_NOTE_MS,
  routeSimEvent,
  serverErrorText,
  type NoticeKind,
} from './ui/notify.js';
import { SHIELD_CARD_MS } from './ui/shieldCard.js';

type CalloutPayload = NonNullable<ReturnType<typeof calloutFor>>;
type BubblePayload = NonNullable<ReturnType<typeof rivalBubbleFor>>;

export interface WsRouterDeps {
  store: ClientStore;
  net: Pick<NetClient, 'joinWithTicket'>;
  input: Pick<InputController, 'reset' | 'predicting' | 'settle' | 'applyAck'>;
  analytics: Pick<Analytics, 'track'>;
  send: (msg: ClientMessage, quiet?: boolean) => boolean;
  notify: (kind: NoticeKind, text: string, extra?: string) => void;
  setSwitching: (s: ClientStore['network']['switching']) => void;
  clearFollow: () => void;
  pushCallout: (c: CalloutPayload, nowMs: number) => void;
  pushBubble: (b: BubblePayload, nowMs: number) => void;
  getDisplayName: () => string | null;
  setDisplayName: (name: string) => void;
  getLastOrderAt: () => number | null;
  clearRejoinFinishedVid: () => void;
  clearDepletedRunVid: () => void;
  refreshDriveFirst: () => void;
  refreshDaily: (force?: boolean) => void;
  ensureTimedRunMode: () => void;
  noteRunStart: () => void;
  noteMyOrders: () => void;
  maybeAutoKeep: () => void;
  checkRunEnd: () => void;
  startDrivingIfPending: () => void;
  pollNetwork: () => Promise<void>;
  getRunAiLog: () => RunAiLog | null;
  /** Invoked whenever `welcome` lands (for syncing `document.body.dataset.site`, etc.). */
  onSiteChanged?: (siteId: SiteId) => void;
  /** Optional hook invoked after `welcome` is applied (e.g. `?room=XXXX` auto-join & Daily ghost fetch). */
  onWelcome?: () => void;
  /** Optional hook invoked after `delta` is applied (e.g. 5 Hz Daily ghost sampling & Commander debrief sync). */
  onDelta?: () => void;
  /** Optional hook invoked for each incoming `SimEvent` in a `delta` (particles, audio, etc.). */
  onSimEvent?: (ev: SimEvent, nowMs: number) => void;
}

export function createWsMessageRouter(deps: WsRouterDeps): (msg: ServerMessage) => void {
  const {
    store,
    net,
    input,
    analytics,
    send,
    notify,
    setSwitching,
    clearFollow,
    pushCallout,
    pushBubble,
    getDisplayName,
    setDisplayName,
    getLastOrderAt,
    clearRejoinFinishedVid,
    clearDepletedRunVid,
    refreshDriveFirst,
    refreshDaily,
    ensureTimedRunMode,
    noteRunStart,
    noteMyOrders,
    maybeAutoKeep,
    checkRunEnd,
    startDrivingIfPending,
    pollNetwork,
    getRunAiLog,
    onSiteChanged,
    onWelcome,
    onDelta,
    onSimEvent,
  } = deps;

  function applySavedChassisIfEligible(): void {
    const me = store.myVehicle();
    if (!me || me.runFinished) return;
    if (me.runMode !== 'freerange' && me.runStartedAt != null) return;
    const wantedChassis = typeof store.chassis === 'function' ? store.chassis() : store.ui.chassis;
    if (!wantedChassis || wantedChassis === (me.chassis ?? 'counterbalance')) return;
    const cargoCount = me.cargo?.length ?? 0;
    if (wantedChassis === 'speedster' && cargoCount > 1) return;
    send({ type: 'setChassis', chassis: wantedChassis }, true);
  }

  return function onMessage(msg: ServerMessage): void {
    const now = performance.now();
    analytics.track(eventForServerMessage(msg));
    switch (msg.type) {
      case 'welcome': {
        // A welcome for a different site (switch / relocation) or vehicle (new run) starts a new
        // session: drop the old session's view state *before* applying the new snapshot.
        const prevSite = store.siteId;
        const prevVid = store.you?.vid ?? store.myVid;
        const siteChanged = prevSite !== null && prevSite !== msg.you.siteId;
        const vidChanged = prevVid != null && prevVid !== (msg.you.vid ?? null);
        if (siteChanged || vidChanged) {
          store.resetForNewSession(siteChanged);
          clearFollow();
        }
        store.clearAgentCommandPending(); // a fresh connection: no echo for the old command
        const err = store.applyWelcome(msg);
        if (err) {
          store.setConn('error', `Bad snapshot: ${err}`);
          notify('error', 'Could not load the site snapshot.', err);
          return;
        }
        onSiteChanged?.(store.world.siteId);
        if (msg.you.name) {
          setDisplayName(msg.you.name);
        }
        const welcomedMe = store.myVehicle();
        clearRejoinFinishedVid();
        if (welcomedMe && !welcomedMe.runFinished) {
          store.ui.runEnd = null;
          store.ui.runEndDismissedVid = null;
          clearDepletedRunVid();
          if (welcomedMe.runMode) store.ui.runMode = welcomedMe.runMode;
        }
        input.reset();
        // Layer subscriptions are per connection: re-send after every welcome.
        send({ type: 'layers', traffic: store.layers.traffic }, true);
        // Dispatcher's Call opt-out is per connection too (server default: opted in).
        store.dispatchersCall = null;
        if (msg.limits?.dispatchersCall && !store.ui.dispatchersCall) {
          send({ type: 'dispatchersCallPref', enabled: false }, true);
        }
        // Apply persisted forklift chassis preference when pre-run (before Blitz clock starts) or Free Range.
        applySavedChassisIfEligible();
        const sw = store.network.switching;
        if (sw?.status === 'pending') {
          setSwitching({
            siteId: sw.siteId,
            status: 'done',
            message:
              msg.you.siteId === sw.siteId
                ? `Now on ${msg.you.siteId.toUpperCase()}.`
                : `The lobby placed you on ${msg.you.siteId.toUpperCase()} (${sw.siteId.toUpperCase()} was unavailable).`,
          });
        }
        refreshDriveFirst();
        refreshDaily(true);
        // Run 1 is a timed run: Daily Shift by default, or Blitz when toggled off on the intro.
        ensureTimedRunMode();
        noteRunStart();
        maybeAutoKeep();
        checkRunEnd();
        startDrivingIfPending();
        onWelcome?.();
        void pollNetwork();
        break;
      }
      case 'delta': {
        const me = store.myVehicle();
        const predicting = store.isDriving() && input.predicting(now, me);
        const events = store.applyDelta(msg, { acceptMyPose: !predicting });
        if (!predicting) input.settle(store.world.t, now);
        // Routing (ui/notify.ts): my scoring/run events → world popup; my interact hints → the
        // alert line (Drive); floor-wide hints answering a Floor order → the order line (Floor).
        // The FLOOR feed reads store.events itself; everything else is dropped.
        const hudMode = store.hudMode();
        const calloutVid = store.renderMyVid();
        const calloutKey = store.you?.clientId ?? null;
        for (const ev of events) {
          onSimEvent?.(ev, now);
          if (ev.type === 'fare' && calloutVid && ev.vid === calloutVid && typeof ev.pts === 'number') {
            store.ui.coachFare = { pts: ev.pts, at: Date.now() };
          }
          const c = calloutFor(ev, calloutVid, calloutKey) ?? eventCalloutFor(ev, calloutVid);
          if (c) pushCallout(c, now);
          const b = rivalBubbleFor(ev, calloutVid);
          if (b) pushBubble(b, now);
          const route = routeSimEvent(ev, hudMode, calloutVid, calloutKey);
          if (route === 'alert') store.ui.alert = noticeAlert('hint', ev.text, Date.now());
          else if (route === 'orderLine') store.ui.orderNote = { text: ev.text, until: Date.now() + ORDER_NOTE_MS };
        }
        noteRunStart();
        noteMyOrders();
        maybeAutoKeep();
        checkRunEnd();
        onDelta?.();
        break;
      }
      case 'brainDecision': {
        const vid = resolveDecisionVid(msg, store.world.vehicles);
        if (!vid) break;
        const d = {
          vid,
          reqId: msg.reqId,
          kind: msg.kind,
          note: msg.note,
          latencyMs: msg.latencyMs,
          model: msg.model,
          decision: msg.decision,
          ...(msg.confidence !== undefined ? { confidence: msg.confidence } : {}),
          ...(msg.probabilities ? { probabilities: msg.probabilities } : {}),
          at: Date.now(),
        };
        store.brainDecisions.set(vid, d);
        const me = store.isDriving() ? store.myVehicle() : null;
        const log = getRunAiLog();
        if (me && log && !me.runFinished) {
          const ids = Array.isArray(msg.decision.orderIds) ? (msg.decision.orderIds as unknown[]) : [];
          const touchesMine = ids.some((id) => log.myOrderIds.has(String(id)));
          if (vid === me.rivalId || touchesMine) pushCapped(log.rivalDecisions, d);
        }
        if (store.isDriving() && vid === store.myVehicle()?.rivalId) store.changed();
        break;
      }
      case 'ack': {
        const v = store.myVehicle();
        if (v && v.human) input.applyAck(store.world, v, msg);
        checkRunEnd();
        break;
      }
      case 'presence': {
        const before = store.you?.vid ?? null;
        store.applyPresence(msg.players);
        const after = store.you?.vid ?? null;
        if (after !== before) {
          input.reset();
          if (after !== null) applySavedChassisIfEligible();
        }
        break;
      }
      case 'brainHealth':
        store.setBrainHealth(msg);
        break;
      case 'phase':
        store.setPhase({ phase: msg.phase, resumesAt: msg.resumesAt, reason: msg.reason });
        break;
      case 'error': {
        if (msg.code === 'REQUEUE_REQUIRED') {
          if (store.you) {
            store.you = { ...store.you, role: 'spectator', vid: null };
          }
          store.myVid = null;
          store.dedicatedVid = null;
          notify('hint', msg.message || 'Your driver slot expired. Re-join the waiting line to drive.');
          store.changed();
          break;
        }
        const errMsg = serverErrorText(msg.code, msg.message);
        notify(errorKind(store.hudMode(), Date.now(), getLastOrderAt()), errMsg);
        if (store.ui.heatLobbyOpen && /heat|room|rate_limited|full/i.test(`${msg.code} ${msg.message}`)) {
          store.ui.heatLobbyError = errMsg;
          store.changed();
        }
        if (store.ui.commanderSetupOpen && /commander|squad|capacity|rate_limited/i.test(`${msg.code} ${msg.message}`)) {
          store.ui.commanderError = errMsg;
          store.changed();
        }
        // Any server refusal (incl. internal_error / spectator_forbidden / vehicle_changed) answers
        // an in-flight Co-Pilot command: it will not echo. Exclude unrelated cooldown rate limits
        // (e.g. honk/cosmetics/chassis spam) so they don't cancel a pending Co-Pilot command.
        if (msg.code !== 'rate_limited') {
          store.clearAgentCommandPending();
        }
        const sw = store.network.switching;
        if (sw?.status === 'pending' && /transfer|site/i.test(msg.code)) {
          setSwitching({ siteId: sw.siteId, status: 'error', message: msg.message });
        }
        break;
      }
      case 'runEvicted': {
        input.reset();
        store.applyRunEvicted(msg, getDisplayName());
        const reasonText =
          msg.reason === 'idle_timeout'
            ? 'Session ended due to inactivity · Forklift released for the next driver in line'
            : isLeaseEvictionReason(msg.reason)
              ? 'Contention lease expired · Forklift released for the next driver in line'
              : 'Shift complete · Forklift released for the next driver in line';
        notify('runSummary', `RUN OVER · ${Math.round(msg.pts)} PTS`, reasonText);
        break;
      }
      case 'commandEcho': {
        const copilotEcho = Boolean(msg.directive || store.ui.agentCommandPending);
        if (copilotEcho) {
          const log = getRunAiLog();
          const echo = directiveEchoFrom(msg, Date.now());
          if (log && echo) pushCapped(log.directives, echo);
          store.applyAgentEcho(msg);
        }
        const shield = shieldCardFor(msg, store.shieldStrikes + 1);
        if (shield) {
          // Model Armor blocked it: the 🛡 card replaces the generic refusal line.
          store.shieldStrikes += 1;
          store.ui.shield = { ...shield, until: Date.now() + SHIELD_CARD_MS };
          store.changed();
          break;
        }
        const detail = msg.parsed && 'echo' in msg.parsed ? msg.parsed.echo : undefined;
        notify(
          msg.executed ? 'status' : 'refusal',
          `“${msg.text}” → ${msg.executed ? 'executed' : 'not executed'}`,
          detail ? `${detail}${msg.reason ? ` (${msg.reason})` : ''}` : (msg.reason ?? undefined),
        );
        break;
      }
      case 'a2uiScreen':
        if (isDispatchersCallScreen(msg)) {
          // Minigame card: only for players with it on; otherwise the sim deadline lapses.
          if (store.isDispatchersCallEnabled()) {
            store.dispatchersCall = newDispatchersCallCard(msg.minigame, Date.now());
            store.changed();
          }
          break;
        }
        store.setA2ui(msg);
        break;
      case 'dispatchersCallReveal':
        store.dispatchersCall = dcApplyReveal(store.dispatchersCall, msg, Date.now());
        store.changed();
        break;
      case 'relocationOffer':
        store.ui.relocationOffer = msg;
        // Drive: the alert line (with Accept); Floor: the relocation pill already shows it.
        notify('relocation', `🚨 ${msg.fromSite.toUpperCase()} surge — ${msg.reason}`);
        store.changed();
        break;
      case 'relocateShard': {
        const target = (msg.toSite ?? msg.siteId) as SiteId;
        store.ui.relocationOffer = null;
        input.reset();
        setSwitching({
          siteId: target,
          status: 'pending',
          message: `Relocating to ${target.toUpperCase()} (+${msg.bonusPts} pts bonus)…`,
        });
        notify(
          'status',
          `Relocating to ${target.toUpperCase()} (+${msg.bonusPts} pts)`,
          'Carrying over your shift score, streak, and active cards.',
        );
        net.joinWithTicket(target, msg.ticket, msg.expiresAt, msg.wsUrl);
        break;
      }
    }
  };
}
