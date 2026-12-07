/**
 * Pure derived state selectors and run-summary projections extracted from `ClientStore`.
 *
 * Strictly acyclic: depends only on leaf UI types/helpers, protocol/sim types,
 * and `state/delta.ts` types — never imports `state.ts`.
 */
import type {
  EvictionReason,
  FloorOrdersStatus,
  PlayerSessionInfo,
  PresenceEntry,
  RunMode,
  SiteLimits,
} from '@warehouse/protocol';
import {
  blitzLeaderboard,
  parseDriverRunInfo,
  type CardHand,
  type FareOffer,
  type FareOption,
  type Vehicle,
  type World,
} from '@warehouse/sim';
import type { AiRecap } from '../ui/aiInsight.js';
import { dcVisible, type DispatchersCallCard } from '../ui/dispatchersCall.js';
import { topLayer } from '../ui/modal.js';
import { activeOverlay, hudMode } from '../ui/mode.js';
import type { ActiveOverlay, HudMode, TopLayer, UiOverlay } from '../ui/types.js';
import type { GuideInfo } from './delta.js';

const RUN_SUFFIX_RE = /^(.*?)\s+Run\s+(\d+)$/i;

/**
 * Parse a display name into its base screen name and run number (e.g. `"Alex Run 2"` -> `{ baseName: "Alex", runNumber: 2 }`).
 * If no `Run N` suffix is present, `runNumber` defaults to 1.
 */
export function parseRunDisplayName(raw: string): { baseName: string; runNumber: number } {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  const m = RUN_SUFFIX_RE.exec(trimmed);
  if (m) {
    const base = m[1].trim();
    const num = Math.max(1, Number.parseInt(m[2], 10) || 1);
    return { baseName: base || 'Driver', runNumber: num };
  }
  return { baseName: trimmed || 'Driver', runNumber: 1 };
}

/**
 * Format a base screen name and run number so the combined name fits within the 18-char display name limit
 * (e.g. `"Alex"`, `1` -> `"Alex Run 1"`).
 */
export function formatRunDisplayName(rawBase: string, runNumber: number): string {
  const { baseName } = parseRunDisplayName(rawBase);
  const runNum = Math.max(1, Math.floor(runNumber));
  const suffix = ` Run ${runNum}`;
  const maxBaseLen = Math.max(2, 18 - suffix.length);
  const clippedBase = baseName.slice(0, maxBaseLen).trim() || 'Dr';
  return `${clippedBase}${suffix}`;
}

/** Advance a screen name to its next run number (e.g. `"Alex Run 1"` -> `"Alex Run 2"`). */
export function nextRunDisplayName(currentName: string): string {
  const { baseName, runNumber } = parseRunDisplayName(currentName);
  return formatRunDisplayName(baseName, runNumber + 1);
}

/** Check whether an eviction reason represents a contention or session lease expiration. */
export function isLeaseEvictionReason(reason: string | null | undefined): boolean {
  return (
    reason === 'session_lease_expired' ||
    reason === 'hard_cap_timeout' ||
    reason === 'zero_deliveries_timeout'
  );
}

export interface RunEndLeaderboardRow {
  rank: number;
  id: string;
  driver: string;
  baseName: string;
  runNumber: number;
  score: number;
  deliveries: number;
  ppm: number;
  onTimePct: number;
  bestStreak: number;
  incidents: number;
  isYou: boolean;
  isYourPastRun: boolean;
  isHuman: boolean;
  isArchived: boolean;
  runMode?: RunMode;
}

export interface RunEndSummary {
  playerName: string;
  basePlayerName?: string;
  runNumber: number;
  nextRunName: string;
  vehicleId: string;
  score: number;
  deliveries: number;
  incidents: number;
  nearMisses: number;
  /** Consecutive near-miss surge streak reached during this run. */
  nearMissStreak?: number;
  rank: number;
  totalVehicles: number;
  humanRank?: number;
  totalHumanRuns?: number;
  shift: number;
  day: number;
  runMode?: RunMode;
  /** Daily Shift details (daily runs only); `best` is this browser's best score for the day. */
  daily?: { dayKey: string; number: number; label: string; blurb: string; best: number; isNewBest: boolean };
  /** Run event tape (`O` on-time, `L` late, `X` incident). */
  tape?: string;
  /** Why the run-over modal opened: the blitz clock expired, battery depleted, or server evicted the slot. */
  reason?: 'timer' | 'battery' | EvictionReason;
  bestStreak: number;
  ppm: number;
  onTimePct: number;
  /** Best fare combo multiplier reached this run (1.0 / 1.2 / 1.5 / 2.0). */
  comboBest?: number;
  /** Rated trips this run and how many were SPEEDY. */
  fareTrips?: number;
  speedyTrips?: number;
  /** Hand cards completed (`status === 'done'`). */
  cardsDone?: number;
  /** Full Blitz-paced leaderboard rows (humans + AI + archived runs in this shift). */
  leaderboardRows?: RunEndLeaderboardRow[];
  /** Previous run points by this same player in this shift (for delta comparison). */
  previousRunPts?: number;
  previousRunNumber?: number;
  bestRunPts?: number;
  /** Next rival directly ahead in Blitz pace. */
  rivalNext?: {
    driver: string;
    ptsAhead: number;
    rank: number;
    isAi: boolean;
  };
  /** Top AI vehicle pace benchmark for comparison. */
  aiBenchmark?: {
    topAiDriver: string;
    topAiPts: number;
    topAiPpm: number;
    topAiOnTimePct: number;
  };
  /** Points of the last run this browser finished (localStorage), for "▲/▼ N vs last run". */
  lastRunPts?: number | null;
  /** "You vs Gemini" recap from real `brainDecision` / `commandEcho` messages; absent = no data. */
  recap?: AiRecap | null;
}

/** The player's own card hand. Human hands are keyed by clientId on the server (sim takeWheel/dealCards). */
export function findMyHand(
  cards: Record<string, CardHand> | null | undefined,
  you: Pick<PlayerSessionInfo, 'clientId'> | null | undefined,
): CardHand | null {
  if (!cards || !you) return null;
  return cards[you.clientId] ?? null;
}

/** Our id as the site / leaderboard see it: the lobby publicId, else `welcome.you.clientId`. */
export function selectSelfPublicId(
  publicId: string | null,
  you: Pick<PlayerSessionInfo, 'clientId'> | null | undefined,
): string | null {
  return publicId ?? you?.clientId ?? null;
}

export function selectVehicle(vehicles: readonly Vehicle[], id: string | null | undefined): Vehicle | null {
  if (!id) return null;
  return vehicles.find((v) => v.id === id) ?? null;
}

export function selectMyVehicle(
  vehicles: readonly Vehicle[],
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined,
  myVid: string | null,
): Vehicle | null {
  return selectVehicle(vehicles, you?.vid ?? myVid ?? null);
}

export function selectIsDriving(
  vehicles: readonly Vehicle[],
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined,
  myVid: string | null,
): boolean {
  const v = selectMyVehicle(vehicles, you, myVid);
  return Boolean(v && v.human);
}

export function selectIsMyVehicleAutopilot(
  vehicles: readonly Vehicle[],
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined,
  myVid: string | null,
): boolean {
  const v = selectMyVehicle(vehicles, you, myVid);
  return Boolean(v && v.human && v.autopilot);
}

export function selectCanHandBack(
  vehicles: readonly Vehicle[],
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined,
  myVid: string | null,
  dedicatedVid: string | null,
): boolean {
  const v = selectMyVehicle(vehicles, you, myVid);
  return Boolean(v && v.human && !v.isPlayerVehicle && v.id !== dedicatedVid);
}

export function selectRenderMyVid(
  vehicles: readonly Vehicle[],
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined,
  myVid: string | null,
): string | null {
  return selectIsDriving(vehicles, you, myVid) ? (you?.vid ?? myVid ?? null) : null;
}

export function selectHudMode(state: {
  vehicles: readonly Vehicle[];
  you: Pick<PlayerSessionInfo, 'vid'> | null | undefined;
  myVid: string | null;
  runEndDismissedVid: string | null;
}): HudMode {
  const me = selectMyVehicle(state.vehicles, state.you, state.myVid);
  return hudMode({
    driving: Boolean(me && me.human),
    myVid: me?.id ?? null,
    runFinished: Boolean(me?.runFinished),
    runEndDismissedVid: state.runEndDismissedVid,
  });
}

export function selectActiveOverlay(state: {
  mode: HudMode;
  runEndOpen: boolean;
  welcomed: boolean;
  hand: CardHand | null;
  dealMinimizedKey: string | null;
  overlay: UiOverlay | null;
  helpOpen: boolean;
  agentDesignerOpen: boolean;
  leaderboardModalOpen: boolean;
  wardrobeOpen?: boolean;
  heatLobbyOpen?: boolean;
  commanderSetupOpen?: boolean;
}): ActiveOverlay {
  return activeOverlay({
    mode: state.mode,
    runEndOpen: state.runEndOpen,
    hand: state.welcomed ? state.hand : null,
    dealMinimizedKey: state.dealMinimizedKey,
    overlay: state.overlay,
    modalOpen:
      state.helpOpen ||
      state.agentDesignerOpen ||
      state.leaderboardModalOpen ||
      Boolean(state.wardrobeOpen) ||
      Boolean(state.heatLobbyOpen) ||
      Boolean(state.commanderSetupOpen),
  });
}

export function selectDispatchersCallVisible(card: DispatchersCallCard | null, now = Date.now()): boolean {
  return card !== null && dcVisible(card, now);
}

export function selectTopLayer(
  state: {
    helpOpen: boolean;
    overlay: ActiveOverlay;
    agentDesignerOpen: boolean;
    leaderboardModalOpen: boolean;
    wardrobeOpen?: boolean;
    heatLobbyOpen?: boolean;
    commanderSetupOpen?: boolean;
    dispatchersCall: DispatchersCallCard | null;
    activeA2uiOpen: boolean;
  },
  now = Date.now(),
): TopLayer {
  return topLayer({
    helpOpen: state.helpOpen,
    overlay: state.overlay,
    agentDesignerOpen: state.agentDesignerOpen,
    leaderboardModalOpen: state.leaderboardModalOpen,
    wardrobeOpen: state.wardrobeOpen,
    heatLobbyOpen: state.heatLobbyOpen,
    commanderSetupOpen: state.commanderSetupOpen,
    dispatchersCallOpen: selectDispatchersCallVisible(state.dispatchersCall, now),
    a2uiOpen: state.activeA2uiOpen,
  });
}

export function selectFloorOrdersNow(
  floorOrders: FloorOrdersStatus | null,
  floorOrdersAt: number,
  now = Date.now(),
): FloorOrdersStatus | null {
  if (!floorOrders) return null;
  const dt = Math.max(0, now - floorOrdersAt);
  const left = (ms: number): number => Math.max(0, ms - dt);
  return {
    rush: { readyInMs: left(floorOrders.rush.readyInMs) },
    p0: { open: floorOrders.p0.open, readyInMs: left(floorOrders.p0.readyInMs) },
    cones: { mine: floorOrders.cones.mine },
    dispatch: { readyInMs: left(floorOrders.dispatch.readyInMs) },
    fleet: { addReadyInMs: left(floorOrders.fleet.addReadyInMs), removable: floorOrders.fleet.removable },
    nl: { left: floorOrders.nl.left, resetInMs: left(floorOrders.nl.resetInMs) },
  };
}

export function selectBotVids(presence: readonly PresenceEntry[]): Set<string> {
  const s = new Set<string>();
  for (const p of presence) if (p.isBot && p.vid) s.add(p.vid);
  return s;
}

export function selectMyGuide(guides: ReadonlyMap<string, GuideInfo>, renderMyVid: string | null): GuideInfo | null {
  return renderMyVid ? (guides.get(renderMyVid) ?? null) : null;
}

export function selectMyFareOffer(driving: boolean, me: Vehicle | null): FareOffer | null {
  const off = driving ? (me?.fareOffer ?? null) : null;
  return off && off.options.length ? off : null;
}

export function selectHighlightedFareOption(offer: FareOffer | null, fareSel: number): FareOption | null {
  if (!offer) return null;
  return offer.options[Math.min(Math.max(0, fareSel), offer.options.length - 1)] ?? null;
}

export function selectMyRival(driving: boolean, me: Vehicle | null, vehicles: readonly Vehicle[]): Vehicle | null {
  if (!driving || !me?.rivalId) return null;
  return selectVehicle(vehicles, me.rivalId);
}

export function selectIsCabViewActive(cabViewPref: boolean, mode: HudMode): boolean {
  return cabViewPref && mode === 'driving';
}

export function selectIsRackLiftActive(rackLiftPref: boolean, cabViewActive: boolean): boolean {
  return rackLiftPref || cabViewActive;
}

export function selectIsRackLiftGraded(limits: Pick<SiteLimits, 'rackLiftMinigame'> | null): boolean {
  return Boolean(limits?.rackLiftMinigame);
}

export function selectIsDispatchersCallEnabled(
  limits: Pick<SiteLimits, 'dispatchersCall'> | null,
  pref: boolean,
): boolean {
  return Boolean(limits?.dispatchersCall) && pref;
}

export interface RunEndRankStats {
  leaderboardRows: RunEndLeaderboardRow[];
  rank: number;
  totalVehicles: number;
  humanRank: number;
  totalHumanRuns: number;
  previousRunPts?: number;
  previousRunNumber?: number;
  bestRunPts: number;
  rivalNext?: RunEndSummary['rivalNext'];
  aiBenchmark?: RunEndSummary['aiBenchmark'];
}

/**
 * Pure projection of Blitz-paced standings, personal past-run comparison,
 * next rival ahead, and top AI benchmark for a finished or evicted run.
 */
export function selectRunEndRankStats(
  world: World,
  opts: {
    vid: string;
    currentName: string;
    baseName: string;
    runNumber: number;
    finalScore: number;
    deliveries: number;
    ppm: number;
    onTimePct: number;
    bestStreak: number;
    incidents: number;
    runMode?: RunMode;
    overrideMyRow?: boolean;
    ensureMyRowPresent?: boolean;
  },
): RunEndRankStats {
  const rows = blitzLeaderboard(world);
  const rankIdx = rows.findIndex((v) => v.id === opts.vid);
  const fallbackRank = rankIdx >= 0 ? rankIdx + 1 : opts.ensureMyRowPresent ? Math.max(1, rows.length) : rows.length;
  const activeVehicleIds = new Set(world.vehicles.map((v) => v.id));

  const leaderboardRows: RunEndLeaderboardRow[] = rows.map((v, i) => {
    const driverLabel = v.driver || `${v.id} (${v.strat})`;
    const parsed = parseDriverRunInfo(driverLabel);
    const isHuman = Boolean(v.human);
    const isArchived = !activeVehicleIds.has(v.id);
    const isMe = v.id === opts.vid;
    const useOverride = isMe && Boolean(opts.overrideMyRow);
    const vScore = useOverride ? opts.finalScore : Math.round(v.blitzPts ?? v.pts ?? 0);
    return {
      rank: i + 1,
      id: v.id,
      driver: driverLabel,
      baseName: v.baseName || parsed.baseName,
      runNumber: v.runNumber || parsed.runNumber,
      score: vScore,
      deliveries: useOverride ? opts.deliveries : (v.shipped ?? 0),
      ppm: useOverride ? opts.ppm : (v.ppm ?? 0),
      onTimePct: useOverride ? opts.onTimePct : (v.onTimePct ?? 100),
      bestStreak: useOverride ? opts.bestStreak : (v.bestStreak ?? v.streak ?? 0),
      incidents: useOverride ? opts.incidents : (v.incidents ?? 0),
      isYou: isMe,
      isYourPastRun:
        !isMe &&
        isHuman &&
        (v.baseName || parsed.baseName).toLowerCase() === opts.baseName.toLowerCase(),
      isHuman,
      isArchived,
      runMode: useOverride ? opts.runMode : v.runMode,
    };
  });

  if (opts.ensureMyRowPresent && !leaderboardRows.some((r) => r.isYou)) {
    leaderboardRows.push({
      rank: fallbackRank,
      id: opts.vid,
      driver: opts.currentName,
      baseName: opts.baseName,
      runNumber: opts.runNumber,
      score: opts.finalScore,
      deliveries: opts.deliveries,
      ppm: opts.ppm,
      onTimePct: opts.onTimePct,
      bestStreak: opts.bestStreak,
      incidents: opts.incidents,
      isYou: true,
      isYourPastRun: false,
      isHuman: true,
      isArchived: true,
      runMode: opts.runMode,
    });
    leaderboardRows.sort((a, b) => b.score - a.score);
    leaderboardRows.forEach((r, idx) => {
      r.rank = idx + 1;
    });
  }

  const myRowIdx = leaderboardRows.findIndex((r) => r.isYou);
  const rank = opts.ensureMyRowPresent
    ? myRowIdx >= 0
      ? myRowIdx + 1
      : fallbackRank
    : fallbackRank;
  const humanRows = leaderboardRows.filter((r) => r.isHuman);
  const humanIdx = humanRows.findIndex((r) => r.isYou);
  const humanRank = humanIdx >= 0 ? humanIdx + 1 : Math.max(1, humanRows.length);

  const yourPastRuns = leaderboardRows
    .filter((r) => r.isYourPastRun)
    .sort((a, b) => b.runNumber - a.runNumber);
  const previousRun = yourPastRuns[0];
  const allYourRuns = leaderboardRows.filter((r) => r.isYou || r.isYourPastRun);
  const bestRunPts = allYourRuns.reduce((max, r) => Math.max(max, r.score), opts.finalScore);

  const aboveIdx = opts.ensureMyRowPresent ? myRowIdx : rankIdx;
  const rivalAbove = aboveIdx > 0 ? leaderboardRows[aboveIdx - 1] : undefined;
  const rivalNext = rivalAbove
    ? {
        driver: rivalAbove.driver,
        ptsAhead: Math.max(1, rivalAbove.score - opts.finalScore),
        rank: rivalAbove.rank,
        isAi: !rivalAbove.isHuman,
      }
    : undefined;

  const topAi = leaderboardRows.find((r) => !r.isHuman);
  const aiBenchmark = topAi
    ? {
        topAiDriver: topAi.driver,
        topAiPts: topAi.score,
        topAiPpm: topAi.ppm,
        topAiOnTimePct: topAi.onTimePct,
      }
    : undefined;

  return {
    leaderboardRows,
    rank,
    totalVehicles: Math.max(1, opts.ensureMyRowPresent ? leaderboardRows.length : rows.length),
    humanRank,
    totalHumanRuns: Math.max(1, humanRows.length),
    previousRunPts: previousRun?.score,
    previousRunNumber: previousRun?.runNumber,
    bestRunPts,
    rivalNext,
    aiBenchmark,
  };
}
