/**
 * Client store: the single source of truth that every HUD module reads.
 *
 * All data here comes from real server messages (welcome snapshot, deltas,
 * presence, brainHealth, phase, /api/network). Nothing is invented: values that
 * have not arrived yet stay `null` and the UI renders "—".
 */
import type { DriveCameraMode } from './render/iso.js';
export type { DriveCameraMode };
import {
  isTimedRun,
  type A2uiScreenMessage,
  type AgentDirective,
  type BoardRow,
  type BrainHealthMessage,
  type CommandEchoMessage,
  type CommanderLeaderboardResponse,
  type CommanderSquadState,
  type CoopHallResponse,
  type CoopWaveState,
  type CosmeticLoadout,
  type DailyBoardResponse,
  type DailyGhostsResponse,
  type DeltaMessage,
  type DispatchSourceZone,
  type DispatchTargetBay,
  type EvictionReason,
  type FloorOrdersStatus,
  type ForkliftClass,
  type HeatRoomState,
  type LeaderboardEntry,
  type Phase,
  type PlayerSessionInfo,
  type PresenceEntry,
  type ProfileCosmeticsResponse,
  type QueueStatus,
  type RelocationOfferMessage,
  type RunEvictedMessage,
  type RunMode,
  type SiteId,
  type SiteLimits,
  type SiteStatus,
  type VehicleDecision,
  type WeeklyTrialResponse,
  type WelcomeMessage,
} from '@warehouse/protocol';
import {
  readDispatchersCallOverride,
  saveDispatchersCallPref,
  type DispatchersCallCard,
} from './ui/dispatchersCall.js';
import {
  board as simBoard,
  buildMap,
  createWorld,
  dayIndex,
  DIFFICULTY,
  flatPathFlag,
  restore,
  shiftIndex,
  type Archetype,
  type CardHand,
  type CompletedRunRecord,
  type DayHistoryEntry,
  type FareOffer,
  type FareOption,
  type HallEntry,
  type SimEvent,
  type Vehicle,
  type World,
  type WorldSnapshotV5,
} from '@warehouse/sim';
import type { RenderLayers, RenderVehicleOverlay } from './renderer.js';
import { cycleDailyGhostMode as advanceDailyGhostMode, type DailyGhostMode } from './render/ghost.js';
import type { RivalDecision, RunAiLog, ShieldCard } from './ui/aiInsight.js';
import { loadDailyGhostMode, saveDailyGhostMode } from './ui/daily.js';
import { fareOfferKey } from './ui/fareChoice.js';
import {
  DRAWER_TABS,
  FLYOUT_IDS,
  type ActiveOverlay,
  type AlertState,
  type CameraViewMode,
  type DrawerTab,
  type FeedNote,
  type FlyoutId,
  type GfxOverride,
  type GraphicsQuality,
  type HudMode,
  type HudStyle,
  type LeaderboardModalTab,
  type TopLayer,
  type UiOverlay,
  type VisualPrefs,
} from './ui/types.js';
import {
  appendSeries,
  applyActiveCrisisDelta,
  applyBayWindowsDelta,
  applyCoopWaveDelta,
  applyOrdersDelta,
  applyQuantisedDelta,
  ARCHETYPES,
  BRAIN_LOG_CAP,
  brainEntryFromEvent,
  cloneCommanderSquadState,
  cloneHeatRoomState,
  createSideState,
  denseHeat,
  EVENT_CAP,
  makeClientVehicle,
  mergeEvents,
  mergeOwnHand,
  SERIES_CAP,
  unflattenPath,
  type ApplyDeltaOptions,
  type BrainLogEntry,
  type GuideInfo,
  type VehicleSideState,
} from './state/delta.js';
import {
  findMyHand,
  formatRunDisplayName,
  isLeaseEvictionReason,
  nextRunDisplayName,
  parseRunDisplayName,
  selectActiveOverlay,
  selectBotVids,
  selectCanHandBack,
  selectDispatchersCallVisible,
  selectFloorOrdersNow,
  selectHighlightedFareOption,
  selectHudMode,
  selectIsCabViewActive,
  selectIsDispatchersCallEnabled,
  selectIsDriving,
  selectIsMyVehicleAutopilot,
  selectIsRackLiftActive,
  selectIsRackLiftGraded,
  selectMyFareOffer,
  selectMyGuide,
  selectMyRival,
  selectMyVehicle,
  selectRenderMyVid,
  selectRunEndRankStats,
  selectSelfPublicId,
  selectTopLayer,
  selectVehicle,
  type RunEndLeaderboardRow,
  type RunEndSummary,
} from './state/selectors.js';
import {
  ARCADE_ISO_STEER_KEY,
  CAB_VIEW_KEY,
  CAMERA_VIEW_KEY,
  CHASSIS_KEY,
  clampSoundVolume,
  DEFAULT_SOUND_VOLUME,
  defaultContractsCollapsed,
  DRIVE_CAMERA_KEY,
  GRAPHICS_QUALITY_KEY,
  GRAPHICS_QUALITY_LEVELS,
  HUD_MINIMAL_KEY,
  HUD_STYLE_KEY,
  POST_FX_KEY,
  RACK_LIFT_KEY,
  readArcadeIsoSteerPref,
  readCabViewPref,
  readCameraViewMode,
  readChassisPref,
  readDriveCameraMode,
  readGraphicsQualityPref,
  readHudMinimal,
  readHudStyle,
  readPostFxPref,
  readRackLiftOverride,
  readShiftLightingPref,
  readSoundEnabledPref,
  readSoundVolumePref,
  readVisualFxPref,
  resolveGfxOverride,
  saveArcadeIsoSteerPref,
  saveCabViewPref,
  saveCameraViewMode,
  saveChassisPref,
  saveDriveCameraMode,
  saveGraphicsQualityPref,
  saveHudMinimal,
  saveHudStyle,
  savePostFxPref,
  saveRackLiftPref,
  saveShiftLightingPref,
  saveSoundEnabledPref,
  saveSoundVolumePref,
  saveVisualFxPref,
  SHIFT_LIGHTING_KEY,
  SOUND_ENABLED_KEY,
  SOUND_VOLUME_KEY,
  VISUAL_FX_KEY,
} from './state/storage.js';

// Re-export extracted types, constants, and helpers for 100% backwards compatibility.
export {
  DRAWER_TABS,
  FLYOUT_IDS,
  type CameraViewMode,
  type DrawerTab,
  type FlyoutId,
  type GfxOverride,
  type GraphicsQuality,
  type HudStyle,
  type LeaderboardModalTab,
  type UiOverlay,
  type VisualPrefs,
};
export {
  appendSeries,
  applyActiveCrisisDelta,
  applyBayWindowsDelta,
  applyCoopWaveDelta,
  applyOrdersDelta,
  applyQuantisedDelta,
  BRAIN_LOG_CAP,
  brainEntryFromEvent,
  cloneCommanderSquadState,
  cloneHeatRoomState,
  createSideState,
  denseHeat,
  EVENT_CAP,
  makeClientVehicle,
  mergeEvents,
  mergeOwnHand,
  SERIES_CAP,
  unflattenPath,
  type ApplyDeltaOptions,
  type BrainLogEntry,
  type GuideInfo,
  type VehicleSideState,
};
export {
  findMyHand,
  formatRunDisplayName,
  isLeaseEvictionReason,
  nextRunDisplayName,
  parseRunDisplayName,
  selectRunEndRankStats,
  type RunEndLeaderboardRow,
  type RunEndSummary,
};
export {
  ARCADE_ISO_STEER_KEY,
  CAB_VIEW_KEY,
  CAMERA_VIEW_KEY,
  CHASSIS_KEY,
  clampSoundVolume,
  DEFAULT_SOUND_VOLUME,
  defaultContractsCollapsed,
  DRIVE_CAMERA_KEY,
  GRAPHICS_QUALITY_KEY,
  GRAPHICS_QUALITY_LEVELS,
  HUD_MINIMAL_KEY,
  HUD_STYLE_KEY,
  POST_FX_KEY,
  RACK_LIFT_KEY,
  readArcadeIsoSteerPref,
  readCabViewPref,
  readCameraViewMode,
  readChassisPref,
  readDriveCameraMode,
  readGraphicsQualityPref,
  readHudMinimal,
  readHudStyle,
  readPostFxPref,
  readRackLiftOverride,
  readShiftLightingPref,
  readSoundEnabledPref,
  readSoundVolumePref,
  readVisualFxPref,
  resolveGfxOverride,
  saveArcadeIsoSteerPref,
  saveCabViewPref,
  saveCameraViewMode,
  saveChassisPref,
  saveDriveCameraMode,
  saveGraphicsQualityPref,
  saveHudMinimal,
  saveHudStyle,
  savePostFxPref,
  saveRackLiftPref,
  saveShiftLightingPref,
  saveSoundEnabledPref,
  saveSoundVolumePref,
  saveVisualFxPref,
  SHIFT_LIGHTING_KEY,
  SOUND_ENABLED_KEY,
  SOUND_VOLUME_KEY,
  VISUAL_FX_KEY,
};

export interface CosmeticsProfileState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  error: string | null;
  data: ProfileCosmeticsResponse | null;
  updatedAt: number | null;
}

export type ConnStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'error';

export interface NetworkState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  error: string | null;
  sites: SiteStatus[];
  leaderboard: LeaderboardEntry[];
  updatedAt: number | null;
  switching: { siteId: SiteId; status: 'pending' | 'error' | 'done'; message: string } | null;
}

export interface PhaseInfo {
  phase: Phase;
  resumesAt?: number;
  reason?: string;
}

export interface UiState {
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  helpOpen: boolean;
  /** Full-screen Leaderboard & Silly Superlatives modal (#leaderboardModal). */
  leaderboardModalOpen: boolean;
  leaderboardModalTab: LeaderboardModalTab;
  /** Co-Pilot & Agent Designer modal (#agent-designer-modal). */
  agentDesignerOpen: boolean;
  /** Mastery Wardrobe modal (#wardrobeModal). */
  wardrobeOpen: boolean;
  /** Synced Blitz Heats modal (#heatLobbyModal). */
  heatLobbyOpen: boolean;
  /** True while a Heat Lobby HTTP action is in flight. */
  heatLobbyBusy: boolean;
  /** Last real Heat Lobby error message (null when healthy). */
  heatLobbyError: string | null;
  /** Shift Commander Squad Setup modal (#commanderModal). */
  commanderSetupOpen: boolean;
  /** Last real Shift Commander error message (null when healthy). */
  commanderError: string | null;
  /** `runEndsAt` of the last finished Shift Commander debrief the player dismissed. */
  commanderSummaryDismissedAt: number | null;
  /** Daily Shift ghost display preference (`'leader' | 'mine' | 'off'`), persisted. */
  dailyGhostMode: DailyGhostMode;
  /** Selected forklift chassis class ('counterbalance' | 'reach' | 'speedster'), persisted. */
  chassis: ForkliftClass;
  /** True while waiting for an `agentCommand` response / `commandEcho` from the server. */
  agentCommandPending: boolean;
  /** Last `commandEcho` resulting from an `agentCommand` or directive update. */
  lastAgentEcho: CommandEchoMessage | null;
  /** Explicit HUD overlay (chat bar, held-Tab standings sheet, ☰ menu); null = none. */
  overlay: UiOverlay | null;
  /** Menu flyout currently open (one at a time); null = none. */
  flyout: FlyoutId | null;
  /** Floor orders → 📦 Dispatch popover open. */
  dispatchOpen: boolean;
  /** Dispatch draft (From zone / To bay / count / P0). */
  dispatchDraft: { sourceZone: DispatchSourceZone; targetBay: DispatchTargetBay; count: number; p0: boolean };
  /** Chat target: Co-Pilot (`agentCommand`) or the Floor (`nlCommand`). */
  chatTarget: 'copilot' | 'floor';
  /** HUD Full (false) / Minimal (true): minimal hides dash hints and the contracts card. Persisted. */
  hudMinimal: boolean;
  /** Drive HUD layout style: uncluttered `'arcade'` (default) vs full-telemetry `'dispatch'`. Persisted. */
  hudStyle: HudStyle;
  /** Arcade directional keyboard steering in Fixed-Floor Iso (opt-in, default false). Persisted. */
  arcadeIsoSteer: boolean;
  /**
   * Driving camera orientation mode:
   * - `'fixed'` (default): floor stays locked in its standard isometric aspect while the forklift rotates.
   * - `'headingUp'`: while driving, the forklift always drives straight up on screen and steering rotates the board.
   */
  driveCameraMode: DriveCameraMode;
  /** Rack Lift Minigame (3D vertical shelf lifting + Hold-E height gauge); default ON unless explicitly disabled. */
  rackLiftMinigame: boolean;
  /**
   * 3-mode camera view preference ('iso' | 'chase' | 'cab'); default `'iso'`.
   * Only takes effect while driving (Floor mode always uses `'iso'`).
   */
  cameraViewMode: CameraViewMode;
  /**
   * Cab View (first-person forklift camera) preference; kept in sync with `cameraViewMode === 'cab'`.
   */
  cabView: boolean;
  /** Subtle architectural shift lighting preference (default true). */
  shiftLighting: boolean;
  /** Particles & cargo stack lean preference (default true). */
  visualFx: boolean;
  /** Bloom & Post-FX pipeline preference (default true). */
  postFx: boolean;
  /** 3D WebGL graphics quality preset (`low` | `medium` | `high` | `ultra`, default `'high'`). */
  graphicsQuality: GraphicsQuality;
  /** Procedural Web Audio sound FX toggle (default false — muted by default). */
  soundEnabled: boolean;
  /** Procedural Web Audio master volume (default 0.45, clamped 0..1). */
  soundVolume: number;
  /** URL query renderer override (`?gfx=2d` or `?gfx=3d`, else null). */
  gfxOverride: GfxOverride;
  /**
   * Player's Dispatcher's Call preference (`?dispatch=` / localStorage; default true). The
   * site must also enable it (`welcome.limits.dispatchersCall`).
   */
  dispatchersCall: boolean;
  /** Contracts card collapsed to its header. */
  contractsCollapsed: boolean;
  /** Vehicle the floor camera follows (Floor view inspector → Follow); null = free camera. */
  followVid: string | null;
  /** Rank when the current run started (for "▲ n from start" on the results sheet). */
  runStartRank: { vid: string; rank: number } | null;
  /** Value chart window in game-minutes (240 / 480 / 1440). */
  valueWindow: number;
  /** Card ids selected in the current deal offer. */
  offerSel: Set<string>;
  /** Identity of the offer the selection belongs to (reset when a new offer arrives). */
  offerKey: string | null;
  /** Highlighted option index in the driver's open order choice (Q cycles, F confirms). */
  fareSel: number;
  /** Identity of the order choice `fareSel` belongs to (reset to the Co-Pilot pick on change). */
  fareKey: string | null;
  /** Whether the bottom-left `#fare` order-choice chip is expanded in Arcade HUD mode. */
  fareExpanded: boolean;
  /** Populated when the player's 3-Minute Blitz run finishes (`runFinished === true`). */
  runEnd: RunEndSummary | null;
  /** Selected driver play mode ('blitz' | 'freerange' | 'daily'). */
  runMode: RunMode;
  /** Active cross-site surge relocation offer (+75 pts) when current shard is crowded. */
  relocationOffer: RelocationOfferMessage | null;
  /** Offer key the player tucked away with Esc (the contracts card shows an "offer waiting" row instead). */
  dealMinimizedKey: string | null;
  /** Vehicle id whose run-over summary the player dismissed (keeps it from re-popping every delta). */
  runEndDismissedVid: string | null;
  /** DRIVE alert line (`#alert`): one at a time, newest wins, auto-clears (see ui/notify.ts). */
  alert: AlertState | null;
  /** Client notices merged into the FLOOR feed (newest first, deduped, ≤3). */
  feedNotes: FeedNote[];
  /** FLOOR: transient Floor-order refusal line above the orders bar (`#orderNote`). */
  orderNote: { text: string; until: number } | null;
  /** "Start driving" pressed before the welcome arrived: drive as soon as it does ("Connecting…"). */
  pendingDrive: boolean;
  /** My last real `fare` event this run (Run 1 coach "Nice! +N"). */
  coachFare: { pts: number; at: number } | null;
  /** 🛡 card for the last Model-Armor-blocked command (auto-clears at `until`). */
  shield: (ShieldCard & { until: number }) | null;
}

/** An `agentCommand` with no `commandEcho` / `error` after this long stops showing as pending. */
export const AGENT_COMMAND_TIMEOUT_MS = 10_000;

/** Fresh Floor dispatch draft (also restored by `resetForNewSession`). */
export function defaultDispatchDraft(): UiState['dispatchDraft'] {
  return { sourceZone: 'any', targetBay: 'auto', count: 1, p0: false };
}

export class ClientStore {
  world: World;
  you: PlayerSessionInfo | null = null;
  /** Current driver vehicle ID (null when spectating or after eviction). */
  myVid: string | null = null;
  /** The vehicle spawned for us at join (a player vehicle, cannot be "handed back"). */
  dedicatedVid: string | null = null;
  siteId: SiteId | null = null;
  welcomed = false;
  /** Active FIFO queue status when all driver slots are full (or null when not queued). */
  queue: QueueStatus | null = null;
  /** Today's Daily Shift leaderboard from `GET /api/daily` (null until fetched / on error). */
  dailyBoard: DailyBoardResponse | null = null;
  /** Today's Daily Shift live ghost tracks from `GET /api/daily/ghosts` (null until fetched / on error). */
  dailyGhosts: DailyGhostsResponse | null = null;
  /** Last real Daily ghosts fetch error (never fabricates ghosts on failure). */
  dailyGhostsError: string | null = null;
  /** Active Co-Op Shift Quota Wave state from welcome/delta (mirrored on `world.coopWave`). */
  coopWave: CoopWaveState | null = null;
  /** Active per-player scoped Blitz Heat room state from welcome/delta. */
  heatRoom: HeatRoomState | null = null;
  /** Active per-player scoped Shift Commander squad state from welcome/delta. */
  commanderSquad: CommanderSquadState | null = null;
  /** Commander League leaderboard from `GET /api/commander/leaderboard`. */
  commanderLeaderboard: CommanderLeaderboardResponse | null = null;
  /** Co-Op Shift Quota Hall of Fame from `GET /api/coop/hall`. */
  coopHall: CoopHallResponse | null = null;
  /** Weekly Featured Floor Trial metadata & leaderboard from `GET /api/trials/weekly`. */
  weeklyTrial: WeeklyTrialResponse | null = null;
  /** Whether to automatically claim the seat as soon as our queue lease becomes 'ready'. */
  autoClaimSeat = true;
  /** Reason the server evicted our driver slot at run end / idle / contention lease expiry. */
  evictedReason: EvictionReason | null = null;
  /** The player's lobby-issued resume code (`JoinResponse.resumeToken`), shown as "resume code". */
  resumeCode: string | null = null;
  /** Last `/api/queue*` failure (e.g. 503 queue_unavailable); null once a queue call succeeds. */
  queueError: string | null = null;
  /**
   * Our own opaque publicId from the lobby (`JoinResponse.publicId`). Used to find our row in the
   * `/api/network` leaderboard. Display-safe, but never persisted as the raw clientId.
   */
  publicId: string | null = null;

  /** Our id as the site / leaderboard see it: the lobby publicId, else `welcome.you.clientId`. */
  selfPublicId(): string | null {
    return selectSelfPublicId(this.publicId, this.you);
  }

  selectedVid: string | null = null;
  highlightStrategy: string | null = null;
  layers: RenderLayers = { routes: true, traffic: false, labels: true, ghost: true };
  coneMode = false;

  readonly overlays = new Map<string, RenderVehicleOverlay>();
  side: VehicleSideState = createSideState();
  events: SimEvent[] = [];
  brainLog: BrainLogEntry[] = [];
  presence: PresenceEntry[] = [];
  brainHealth: BrainHealthMessage | null = null;
  phaseInfo: PhaseInfo | null = null;
  limits: SiteLimits | null = null;
  /** Per-recipient Floor-order state from welcome/delta (null until the server sends it). */
  floorOrders: FloorOrdersStatus | null = null;
  /** `Date.now()` when `floorOrders` arrived: its *InMs fields count down locally from here. */
  floorOrdersAt = 0;
  board: BoardRow[] | null = null;
  activeA2ui: A2uiScreenMessage | null = null;
  /** Open Dispatcher's Call minigame card (with its reveal once it arrives). */
  dispatchersCall: DispatchersCallCard | null = null;
  conn: { status: ConnStatus; text: string } = { status: 'idle', text: '' };
  network: NetworkState = {
    status: 'idle',
    error: null,
    sites: [],
    leaderboard: [],
    updatedAt: null,
    switching: null,
  };
  cosmeticsProfile: CosmeticsProfileState = {
    status: 'idle',
    error: null,
    data: null,
    updatedAt: null,
  };

  /** Bumped when the floor map is rebuilt (welcome / tier change) so the renderer can re-fit. */
  mapVersion = 0;
  /** Bumped on every applied change; UI modules use it as a cheap dirty flag. */
  version = 0;

  /** Pure view state shared by panels and hotkeys (never sent to the server except via actions). */
  ui: UiState = {
    drawerOpen: false,
    drawerTab: 'leaderboard',
    helpOpen: false,
    leaderboardModalOpen: false,
    leaderboardModalTab: 'all',
    agentDesignerOpen: false,
    wardrobeOpen: false,
    heatLobbyOpen: false,
    heatLobbyBusy: false,
    heatLobbyError: null,
    commanderSetupOpen: false,
    commanderError: null,
    commanderSummaryDismissedAt: null,
    dailyGhostMode: loadDailyGhostMode(typeof window !== 'undefined' ? (() => { try { return window.localStorage; } catch { return null; } })() : null),
    chassis: readChassisPref(),
    agentCommandPending: false,
    lastAgentEcho: null,
    overlay: null,
    flyout: null,
    dispatchOpen: false,
    dispatchDraft: defaultDispatchDraft(),
    chatTarget: 'copilot',
    hudMinimal: readHudMinimal(),
    hudStyle: readHudStyle(),
    arcadeIsoSteer: readArcadeIsoSteerPref(),
    driveCameraMode: readDriveCameraMode(),
    rackLiftMinigame: readRackLiftOverride() ?? true,
    cameraViewMode: readCameraViewMode(),
    cabView: readCameraViewMode() === 'cab',
    shiftLighting: readShiftLightingPref(),
    visualFx: readVisualFxPref(),
    postFx: readPostFxPref(),
    graphicsQuality: readGraphicsQualityPref(),
    soundEnabled: readSoundEnabledPref(),
    soundVolume: readSoundVolumePref(),
    gfxOverride: resolveGfxOverride(),
    dispatchersCall: readDispatchersCallOverride() ?? true,
    contractsCollapsed: defaultContractsCollapsed(),
    followVid: null,
    runStartRank: null,
    valueWindow: 480,
    offerSel: new Set<string>(),
    offerKey: null,
    fareSel: 0,
    fareKey: null,
    fareExpanded: false,
    runEnd: null,
    runMode: 'daily',
    relocationOffer: null,
    dealMinimizedKey: null,
    runEndDismissedVid: null,
    alert: null,
    feedNotes: [],
    orderNote: null,
    pendingDrive: false,
    coachFare: null,
    shield: null,
  };

  /** Run 1 drive-first onboarding active (pick sheet skipped, Blitz only, coach on the objective). */
  driveFirst = false;
  /** Latest real `brainDecision` per AI vehicle id. */
  readonly brainDecisions = new Map<string, RivalDecision>();
  /** Per-run log for the results "You vs Gemini" recap (null until a run starts). */
  runAiLog: RunAiLog | null = null;
  /** Model-Armor blocks of my commands this session (shield card strike counter). */
  shieldStrikes = 0;
  /** `Date.now()` when the pending `agentCommand` was sent (null when nothing is pending). */
  agentCommandPendingAt: number | null = null;

  private listeners = new Set<() => void>();

  constructor() {
    // Empty local container until the welcome snapshot replaces it. Nothing from it is displayed
    // as data: every panel waits for `welcomed` before rendering numbers.
    this.world = createWorld({ seed: 1, siteId: 'den-1' });
    this.world.vehicles = [];
    this.world.orders = [];
    this.world.events = [];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  emit(): void {
    this.changed();
  }

  driveCameraMode(): DriveCameraMode {
    return this.ui.driveCameraMode === 'headingUp' ? 'headingUp' : 'fixed';
  }

  setDriveCameraMode(mode: DriveCameraMode): void {
    const next: DriveCameraMode = mode === 'headingUp' ? 'headingUp' : 'fixed';
    this.ui.driveCameraMode = next;
    saveDriveCameraMode(next);
    this.changed();
  }

  toggleDriveCameraMode(): DriveCameraMode {
    const next: DriveCameraMode = this.driveCameraMode() === 'headingUp' ? 'fixed' : 'headingUp';
    this.setDriveCameraMode(next);
    return next;
  }

  /** Drive HUD style (`'arcade'` default, or `'dispatch'`). */
  hudStyle(): HudStyle {
    return this.ui.hudStyle === 'dispatch' ? 'dispatch' : 'arcade';
  }

  setHudStyle(style: HudStyle): void {
    const next: HudStyle = style === 'dispatch' ? 'dispatch' : 'arcade';
    this.ui.hudStyle = next;
    saveHudStyle(next);
    this.changed();
  }

  setHudMinimal(on: boolean): void {
    const next = Boolean(on);
    this.ui.hudMinimal = next;
    saveHudMinimal(next);
    this.changed();
  }

  /** Toggle Drive HUD style between `'arcade'` and `'dispatch'`. */
  toggleHudStyle(): HudStyle {
    const next: HudStyle = this.hudStyle() === 'arcade' ? 'dispatch' : 'arcade';
    this.setHudStyle(next);
    return next;
  }

  /** Cycle Drive HUD via `V`: Arcade -> Minimal -> Dispatch -> Arcade. */
  cycleHudLayout(): { hudStyle: HudStyle; hudMinimal: boolean } {
    if (!this.ui.hudMinimal && this.hudStyle() === 'arcade') {
      this.ui.hudMinimal = true;
    } else if (this.ui.hudMinimal) {
      this.ui.hudMinimal = false;
      this.ui.hudStyle = 'dispatch';
    } else {
      this.ui.hudMinimal = false;
      this.ui.hudStyle = 'arcade';
    }
    saveHudMinimal(this.ui.hudMinimal);
    saveHudStyle(this.ui.hudStyle);
    this.changed();
    return { hudStyle: this.ui.hudStyle, hudMinimal: this.ui.hudMinimal };
  }

  /** Arcade directional WASD/arrow steering preference in Fixed-Floor Iso (opt-in, default false). */
  isArcadeIsoSteerEnabled(): boolean {
    return Boolean(this.ui.arcadeIsoSteer);
  }

  setArcadeIsoSteer(on: boolean): void {
    const next = Boolean(on);
    this.ui.arcadeIsoSteer = next;
    saveArcadeIsoSteerPref(next);
    this.changed();
  }

  /**
   * True only when Arcade directional keyboard steering applies right now:
   * preference ON + Fixed-Floor Iso view (Chase Cam, Cab View, and Forklift Up always use classic car steering).
   */
  isArcadeIsoSteerActive(): boolean {
    return (
      this.isArcadeIsoSteerEnabled() &&
      this.activeCameraViewMode() === 'iso' &&
      this.driveCameraMode() === 'fixed'
    );
  }

  isRackLiftEnabled(): boolean {
    return Boolean(this.ui.rackLiftMinigame);
  }

  setRackLiftMinigame(on: boolean): void {
    const next = Boolean(on);
    this.ui.rackLiftMinigame = next;
    saveRackLiftPref(next);
    this.changed();
  }

  /** Selected forklift chassis class (`counterbalance` | `reach` | `speedster`). */
  chassis(): ForkliftClass {
    return this.ui.chassis;
  }

  setChassis(chassis: ForkliftClass): void {
    this.ui.chassis = chassis;
    saveChassisPref(chassis);
    const me = this.myVehicle();
    if (me && (me.runMode === 'freerange' || me.runStartedAt == null)) {
      me.chassis = chassis;
    }
    this.changed();
  }

  /** Selected 3-mode camera preference ('iso' | 'chase' | 'cab'). */
  cameraViewMode(): CameraViewMode {
    if (this.ui.cameraViewMode === 'chase' || this.ui.cameraViewMode === 'cab') {
      return this.ui.cameraViewMode;
    }
    return this.ui.cabView ? 'cab' : 'iso';
  }

  setCameraViewMode(mode: CameraViewMode): void {
    const next: CameraViewMode = mode === 'chase' || mode === 'cab' ? mode : 'iso';
    this.ui.cameraViewMode = next;
    this.ui.cabView = next === 'cab';
    saveCameraViewMode(next);
    this.changed();
  }

  cycleCameraViewMode(): CameraViewMode {
    const cur = this.cameraViewMode();
    const next: CameraViewMode = cur === 'iso' ? 'chase' : cur === 'chase' ? 'cab' : 'iso';
    this.setCameraViewMode(next);
    return next;
  }

  isChaseViewPref(): boolean {
    return this.cameraViewMode() === 'chase';
  }

  toggleChaseView(): boolean {
    const next: CameraViewMode = this.cameraViewMode() === 'chase' ? 'iso' : 'chase';
    this.setCameraViewMode(next);
    return next === 'chase';
  }

  /** Effective camera view mode right now (Floor mode always uses `'iso'`). */
  activeCameraViewMode(): CameraViewMode {
    return this.hudMode() === 'driving' ? this.cameraViewMode() : 'iso';
  }

  /** Player's Cab View preference (may be on while in Floor mode; see `isCabViewActive`). */
  isCabViewPref(): boolean {
    return this.cameraViewMode() === 'cab';
  }

  setCabView(on: boolean): void {
    if (on) this.setCameraViewMode('cab');
    else if (this.cameraViewMode() === 'cab') this.setCameraViewMode('iso');
    else {
      this.ui.cabView = false;
      this.changed();
    }
  }

  toggleCabView(): boolean {
    this.setCabView(!this.isCabViewPref());
    return this.isCabViewPref();
  }

  /** Subtle architectural shift lighting preference (default true). */
  isShiftLightingEnabled(): boolean {
    return Boolean(this.ui.shiftLighting);
  }

  setShiftLighting(on: boolean): void {
    const next = Boolean(on);
    this.ui.shiftLighting = next;
    saveShiftLightingPref(next);
    this.changed();
  }

  /** Particles & cargo stack lean preference (default true). */
  isVisualFxEnabled(): boolean {
    return Boolean(this.ui.visualFx);
  }

  setVisualFx(on: boolean): void {
    const next = Boolean(on);
    this.ui.visualFx = next;
    saveVisualFxPref(next);
    this.changed();
  }

  /** Bloom & Post-FX preference (default true). */
  isPostFxEnabled(): boolean {
    return Boolean(this.ui.postFx);
  }

  setPostFx(on: boolean): void {
    const next = Boolean(on);
    this.ui.postFx = next;
    savePostFxPref(next);
    this.changed();
  }

  /** 3D WebGL graphics quality preset (`low` | `medium` | `high` | `ultra`; default `'high'`). */
  graphicsQuality(): GraphicsQuality {
    const q = this.ui.graphicsQuality;
    return q === 'low' || q === 'medium' || q === 'ultra' ? q : 'high';
  }

  setGraphicsQuality(quality: GraphicsQuality): void {
    const next: GraphicsQuality =
      quality === 'low' || quality === 'medium' || quality === 'ultra' ? quality : 'high';
    this.ui.graphicsQuality = next;
    saveGraphicsQualityPref(next);
    this.changed();
  }

  /** Procedural Web Audio sound FX toggle (default false — muted by default). */
  isSoundEnabled(): boolean {
    return Boolean(this.ui.soundEnabled);
  }

  setSoundEnabled(on: boolean): void {
    const next = Boolean(on);
    this.ui.soundEnabled = next;
    saveSoundEnabledPref(next);
    this.changed();
  }

  /** Procedural Web Audio master volume (0..1, default 0.45). */
  soundVolume(): number {
    return clampSoundVolume(this.ui.soundVolume);
  }

  setSoundVolume(v: number): void {
    const next = clampSoundVolume(v);
    this.ui.soundVolume = next;
    saveSoundVolumePref(next);
    this.changed();
  }

  /** Optional URL query renderer override (`?gfx=2d` | `?gfx=3d` | null). */
  gfxOverride(): GfxOverride {
    return this.ui.gfxOverride;
  }

  /** Snapshot of all user-configurable visual & audio preferences. */
  visualPrefs(): VisualPrefs {
    return {
      shiftLighting: this.isShiftLightingEnabled(),
      visualFx: this.isVisualFxEnabled(),
      postFx: this.isPostFxEnabled(),
      graphicsQuality: this.graphicsQuality(),
      soundEnabled: this.isSoundEnabled(),
      soundVolume: this.soundVolume(),
      gfxOverride: this.gfxOverride(),
    };
  }

  /** Optimistically apply a cosmetic loadout locally after sending `setCosmetics`. */
  applyLocalCosmetics(loadout: CosmeticLoadout): void {
    if (this.cosmeticsProfile.data) {
      this.cosmeticsProfile = {
        ...this.cosmeticsProfile,
        data: { ...this.cosmeticsProfile.data, equipped: { ...loadout } },
      };
    }
    const me = this.myVehicle();
    if (me) me.cosmetics = { ...loadout };
    this.changed();
  }

  /** Cab View is drawn only while this client drives (Floor mode always uses the iso view). */
  isCabViewActive(): boolean {
    return selectIsCabViewActive(this.isCabViewPref(), this.hudMode());
  }

  /**
   * Lift Mode in effect right now: the player's toggle, or forced on while in the Cab View
   * (first-person without the mast game is just a worse camera).
   */
  isRackLiftActive(): boolean {
    return selectIsRackLiftActive(this.isRackLiftEnabled(), this.isCabViewActive());
  }

  /**
   * Whether this site actually grades lifts (`limits.rackLiftMinigame`; otherwise the server's
   * kill switch ignores `forkHeight`). When false, an active Lift Mode is ungraded practice.
   */
  isRackLiftGraded(): boolean {
    return selectIsRackLiftGraded(this.limits);
  }

  /** Dispatcher's Call on for this player: site flag AND the player's preference. */
  isDispatchersCallEnabled(): boolean {
    return selectIsDispatchersCallEnabled(this.limits, this.ui.dispatchersCall);
  }

  setDispatchersCallPref(on: boolean): void {
    this.ui.dispatchersCall = Boolean(on);
    saveDispatchersCallPref(this.ui.dispatchersCall);
    if (!this.ui.dispatchersCall) this.dispatchersCall = null;
    this.changed();
  }

  vehicle(id: string | null | undefined): Vehicle | null {
    return selectVehicle(this.world.vehicles, id);
  }

  myVehicle(): Vehicle | null {
    return selectMyVehicle(this.world.vehicles, this.you, this.myVid);
  }

  /** True while we hold the wheel of a human-driven vehicle (manual or Co-Pilot autopilot). */
  isDriving(): boolean {
    return selectIsDriving(this.world.vehicles, this.you, this.myVid);
  }

  /**
   * True only during an active, bounded timed run (started Blitz/Daily/Heat shift or active
   * Shift Commander squad). Used to keep backgrounded tabs connected only while a bounded
   * run clock is ticking, so Free Range / pre-start / spectator tabs pause cleanly in background.
   */
  hasActiveTimedRun(): boolean {
    if (this.commanderSquad?.active && !this.commanderSquad.finished) return true;
    const v = this.myVehicle();
    if (!v || !v.human || v.runFinished) return false;
    return isTimedRun(v.runMode) && v.runEndsAt != null;
  }

  /** True while our own leased vehicle is currently being steered by Co-Pilot / AI Autopilot. */
  isMyVehicleAutopilot(): boolean {
    return selectIsMyVehicleAutopilot(this.world.vehicles, this.you, this.myVid);
  }

  /** An `agentCommand` was sent: show it as pending until its echo, an error or the timeout. */
  markAgentCommandPending(now: number): void {
    this.ui.agentCommandPending = true;
    this.agentCommandPendingAt = now;
  }

  /** Clear the pending `agentCommand` flag; returns true when it was set. */
  clearAgentCommandPending(): boolean {
    const was = this.ui.agentCommandPending;
    this.ui.agentCommandPending = false;
    this.agentCommandPendingAt = null;
    return was;
  }

  /** Clear a pending `agentCommand` older than AGENT_COMMAND_TIMEOUT_MS; returns true when it expired. */
  expireAgentCommandPending(now: number): boolean {
    if (!this.ui.agentCommandPending) return false;
    const at = this.agentCommandPendingAt;
    if (at !== null && now - at < AGENT_COMMAND_TIMEOUT_MS) return false;
    return this.clearAgentCommandPending();
  }

  /**
   * A welcome landed on a different site or vehicle: drop view state that belonged to the old
   * session (notices, follow target, offers, drafts, open cards, rival/AI logs). Per-site data
   * (brain health, phase) is cleared only when the site changed.
   */
  resetForNewSession(siteChanged: boolean): void {
    const ui = this.ui;
    ui.feedNotes = [];
    ui.alert = null;
    ui.orderNote = null;
    ui.followVid = null;
    ui.relocationOffer = null;
    ui.dispatchDraft = defaultDispatchDraft();
    ui.dispatchOpen = false;
    ui.coachFare = null;
    ui.shield = null;
    ui.runStartRank = null;
    ui.dealMinimizedKey = null;
    ui.fareSel = 0;
    ui.fareKey = null;
    ui.fareExpanded = false;
    this.activeA2ui = null;
    this.dispatchersCall = null;
    this.coneMode = false;
    this.clearAgentCommandPending();
    // Rival pill + per-run AI recap log belong to the old vehicle.
    this.brainDecisions.clear();
    this.runAiLog = null;
    if (siteChanged) {
      this.brainHealth = null;
      this.phaseInfo = null;
      this.coopWave = null;
      this.heatRoom = null;
      this.commanderSquad = null;
      ui.heatLobbyError = null;
      ui.commanderError = null;
    }
    this.changed();
  }

  /** Set and persist Daily Shift ghost display mode (`'leader' | 'mine' | 'off'`). */
  setDailyGhostMode(mode: DailyGhostMode): void {
    this.ui.dailyGhostMode = mode;
    try {
      saveDailyGhostMode(typeof window !== 'undefined' ? window.localStorage : null, mode);
    } catch {
      /* storage unavailable */
    }
    this.changed();
  }

  /** Cycle Daily Shift ghost display mode (`#1` -> `My Best` -> `Off` -> `#1`). */
  cycleDailyGhostMode(): DailyGhostMode {
    const next = advanceDailyGhostMode(this.ui.dailyGhostMode);
    this.setDailyGhostMode(next);
    return next;
  }

  /** True while either Shift Commander Setup or an undismissed post-run Commander Debrief modal is shown. */
  isCommanderModalOpen(): boolean {
    if (this.ui.commanderSetupOpen) return true;
    const sq = this.commanderSquad;
    return Boolean(sq?.finished && this.ui.commanderSummaryDismissedAt !== sq.runEndsAt);
  }

  /** Apply an incoming commandEcho that carries an AgentDirective immediately to our vehicle. */
  applyAgentEcho(msg: CommandEchoMessage): void {
    this.clearAgentCommandPending();
    this.ui.lastAgentEcho = msg;
    const v = this.myVehicle();
    if (v && msg.directive) {
      const dir = msg.directive as AgentDirective;
      v.directive = { ...(v.directive ?? {}), ...dir } as Vehicle['directive'];
      if (typeof dir.autopilot === 'boolean') v.autopilot = dir.autopilot;
      const persona = dir.persona ?? dir.strategy;
      if (persona && (ARCHETYPES as string[]).includes(persona)) {
        v.strategy = persona as Archetype;
      }
      if (dir.tactics && typeof dir.tactics === 'object') {
        v.tactics = {
          ...v.tactics,
          ...dir.tactics,
          flatPath: dir.tactics.flatPath === undefined ? v.tactics.flatPath : flatPathFlag(dir.tactics.flatPath),
        };
      }
    }
    this.changed();
  }

  /** Driving a vehicle that belongs to an AI (Esc / Hand back returns it). */
  canHandBack(): boolean {
    return selectCanHandBack(this.world.vehicles, this.you, this.myVid, this.dedicatedVid);
  }

  /** Vehicle id the renderer should follow (only our own driven vehicle). */
  renderMyVid(): string | null {
    return selectRenderMyVid(this.world.vehicles, this.you, this.myVid);
  }

  /** HUD v3 mode: DRIVE while holding a wheel (until "Watch the floor" after a run), else FLOOR. */
  hudMode(): HudMode {
    return selectHudMode({
      vehicles: this.world.vehicles,
      you: this.you,
      myVid: this.myVid,
      runEndDismissedVid: this.ui.runEndDismissedVid,
    });
  }

  /** The overlay currently covering the HUD (results > contract pick > chat / standings / menu). */
  activeOverlay(): ActiveOverlay {
    return selectActiveOverlay({
      mode: this.hudMode(),
      runEndOpen: this.ui.runEnd !== null,
      welcomed: this.welcomed,
      hand: this.myHand(),
      dealMinimizedKey: this.ui.dealMinimizedKey,
      overlay: this.ui.overlay,
      helpOpen: this.ui.helpOpen,
      agentDesignerOpen: this.ui.agentDesignerOpen,
      leaderboardModalOpen: this.ui.leaderboardModalOpen,
      wardrobeOpen: this.ui.wardrobeOpen,
      heatLobbyOpen: this.ui.heatLobbyOpen,
      commanderSetupOpen: this.isCommanderModalOpen(),
    });
  }

  /** A Dispatcher's Call card is on screen (an expired card lingers until the next UI tick). */
  dispatchersCallVisible(now = Date.now()): boolean {
    return selectDispatchersCallVisible(this.dispatchersCall, now);
  }

  /** The single top layer (ui/modal.ts): gates every hotkey and the driving keys. */
  topLayer(now = Date.now()): TopLayer {
    return selectTopLayer(
      {
        helpOpen: this.ui.helpOpen,
        overlay: this.activeOverlay(),
        agentDesignerOpen: this.ui.agentDesignerOpen,
        leaderboardModalOpen: this.ui.leaderboardModalOpen,
        wardrobeOpen: this.ui.wardrobeOpen,
        heatLobbyOpen: this.ui.heatLobbyOpen,
        commanderSetupOpen: this.isCommanderModalOpen(),
        dispatchersCall: this.dispatchersCall,
        activeA2uiOpen: this.activeA2ui !== null,
      },
      now,
    );
  }

  /** `floorOrders` with every *InMs counted down to `now` (null until the server sends it). */
  floorOrdersNow(now = Date.now()): FloorOrdersStatus | null {
    return selectFloorOrdersNow(this.floorOrders, this.floorOrdersAt, now);
  }

  botVids(): Set<string> {
    return selectBotVids(this.presence);
  }

  myHand(): CardHand | null {
    return findMyHand(this.world.cards, this.you);
  }

  /** Server guidance for our driven vehicle; null (never undefined) when there is none. */
  myGuide(): GuideInfo | null {
    return selectMyGuide(this.side.guides, this.renderMyVid());
  }

  /** The open order choice on our driven vehicle (server `fareOffer`), or null. */
  myFareOffer(): FareOffer | null {
    return selectMyFareOffer(this.isDriving(), this.myVehicle());
  }

  /** Keep the highlight on the Co-Pilot pick (index 0) whenever a different offer arrives. */
  syncFareSel(): void {
    const off = this.myFareOffer();
    const key = fareOfferKey(off);
    if (key !== this.ui.fareKey) {
      this.ui.fareKey = key;
      this.ui.fareSel = 0;
      this.ui.fareExpanded = false;
    } else if (off && this.ui.fareSel >= off.options.length) {
      this.ui.fareSel = 0;
    }
  }

  /** Option currently highlighted in the open choice. */
  highlightedFareOption(): FareOption | null {
    return selectHighlightedFareOption(this.myFareOffer(), this.ui.fareSel);
  }

  /** Our assigned AI rival (server `rivalId`) when it is still on the floor. */
  myRival(): Vehicle | null {
    return selectMyRival(this.isDriving(), this.myVehicle(), this.world.vehicles);
  }

  /**
   * Synchronize `this.presence` and `this.world.vehicles` so that:
   * - Vehicle `isBot`, `isPlayerVehicle`, `human`, and `driver` reflect active `presence` entries
   *   even if `presence` arrived before the vehicle's first light `delta`.
   * - `presence[i].points` and `presence[i].score` stay synced with live `v.sPts` from 10 Hz deltas.
   */
  private syncPresenceWithVehicles(): void {
    const byVid = new Map<string, PresenceEntry>();
    for (const p of this.presence) {
      if (p.vid && (p.role ? p.role === 'driver' : true)) {
        byVid.set(p.vid, p);
      }
    }
    for (const v of this.world.vehicles) {
      if (v.id.startsWith('DRV-')) v.isPlayerVehicle = true;
      const p = byVid.get(v.id);
      if (p) {
        v.isBot = Boolean(p.isBot);
        v.human = true;
        if (p.name) v.driver = p.name;
      } else {
        v.isBot = false;
      }
      const ov = this.overlays.get(v.id);
      if (ov) {
        ov.isBot = Boolean(v.isBot);
        ov.human = v.human;
      }
    }
    for (const p of this.presence) {
      if (p.vid) {
        const v = this.world.vehicles.find((x) => x.id === p.vid);
        if (v) {
          const pts = Math.round(v.sPts);
          p.points = pts;
          p.score = pts;
        }
      }
    }
  }

  // ---- message application -------------------------------------------------

  /** Returns an error string when the snapshot could not be restored (nothing is applied then). */
  applyWelcome(msg: WelcomeMessage): string | null {
    let restored: World | null = null;
    if (msg.snapshot) {
      try {
        restored = restore(msg.snapshot as WorldSnapshotV5);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    if (!restored) return 'Welcome message carried no world snapshot.';

    const siteChanged = this.siteId !== null && this.siteId !== msg.you.siteId;
    if (msg.snapshot && 'activeCrisis' in msg.snapshot) {
      applyActiveCrisisDelta(restored, msg.snapshot.activeCrisis);
    }
    if (msg.snapshot && 'bayWindows' in msg.snapshot) {
      applyBayWindowsDelta(restored, msg.snapshot.bayWindows);
    }
    if (msg.snapshot && 'coopWave' in msg.snapshot) {
      applyCoopWaveDelta(restored, msg.snapshot.coopWave);
    }
    this.coopWave = restored.coopWave ?? null;
    if (msg.snapshot && 'heatRoom' in msg.snapshot) {
      this.heatRoom = msg.snapshot.heatRoom ? cloneHeatRoomState(msg.snapshot.heatRoom) : null;
    } else if (siteChanged) {
      this.heatRoom = null;
    }
    if (msg.snapshot && 'commanderSquad' in msg.snapshot) {
      this.commanderSquad = msg.snapshot.commanderSquad
        ? cloneCommanderSquadState(msg.snapshot.commanderSquad)
        : null;
    } else if (siteChanged) {
      this.commanderSquad = null;
    }
    this.world = restored;
    this.you = msg.you;
    this.myVid = msg.you.vid;
    this.dedicatedVid = msg.you.vid;
    this.siteId = msg.you.siteId;
    this.limits = msg.limits ?? null;
    if (readRackLiftOverride() === null) {
      this.ui.rackLiftMinigame = msg.limits?.rackLiftMinigame ?? true;
    }
    this.floorOrders = msg.floorOrders ?? null;
    this.floorOrdersAt = Date.now();
    this.welcomed = true;
    if (msg.you.role === 'driver' && msg.you.vid) {
      this.evictedReason = null;
      this.queue = null;
    }

    this.overlays.clear();
    this.side = createSideState();
    for (const v of restored.vehicles) {
      if (v.lastDecision) {
        const dec: VehicleDecision = {
          kind: v.lastDecision.kind,
          model: v.lastDecision.model,
          latencyMs: v.lastDecision.latencyMs,
          reason: v.lastDecision.reason,
          t: v.lastDecision.t,
          ...(v.lastDecision.output ? { output: v.lastDecision.output } : {}),
          ...(v.lastDecision.confidence !== undefined ? { confidence: v.lastDecision.confidence } : {}),
        };
        this.side.decisions.set(v.id, dec);
        if (dec.kind === 'cards') this.side.cardDecisions.set(v.id, dec);
        this.side.reasons.set(v.id, v.lastDecision.reason);
      }
    }
    this.events = mergeEvents([], restored.events ?? [], EVENT_CAP);
    this.brainLog = (restored.decisionJournal ?? [])
      .slice(-BRAIN_LOG_CAP)
      .reverse()
      .map((j) => ({
        t: j.tApplied,
        vid: j.agentId,
        kind: j.kind,
        text: `${j.agentId} (${j.persona}) [${j.kind}]: ${j.reason}`,
        model: j.model,
        latencyMs: j.latencyMs,
      }));
    // The snapshot carries the real deliveries/incident log, so the board computed from it is genuine
    // until the server's periodic stats.board arrives.
    this.board = simBoard(restored);
    appendSeries(restored.valueSeries, [], SERIES_CAP);
    restored.series = restored.valueSeries;
    this.ui.offerSel = new Set();
    this.ui.offerKey = null;

    if (siteChanged || !this.vehicle(this.selectedVid)) this.selectedVid = null;
    if (!this.selectedVid && this.isDriving()) this.selectedVid = msg.you.vid;
    if (siteChanged) {
      this.highlightStrategy = null;
      this.presence = [];
    }
    this.syncPresenceWithVehicles();
    this.syncFareSel();
    this.mapVersion++;
    this.changed();
    return null;
  }

  /** Applies a delta; returns the new events (oldest-first) for notification routing. */
  applyDelta(msg: DeltaMessage, opts: ApplyDeltaOptions = {}): SimEvent[] {
    const w = this.world;
    w.t = msg.t;

    if (typeof msg.tier === 'number' && msg.tier !== w.tier) {
      w.tier = msg.tier;
      w.map = buildMap(msg.tier, w.siteId);
      const heat = new Float32Array(w.map.w * w.map.h);
      heat.set(w.heat.subarray(0, Math.min(w.heat.length, heat.length)));
      w.heat = heat;
      this.mapVersion++;
    }

    const prevMyVid = this.you?.vid ?? this.myVid ?? null;
    applyQuantisedDelta(w, msg.vehicles, prevMyVid, this.overlays, this.side, opts);
    this.syncPresenceWithVehicles();
    this.syncFareSel();

    if (Array.isArray(msg.orders)) applyOrdersDelta(w, msg.orders);
    if (msg.activeCrisis !== undefined) applyActiveCrisisDelta(w, msg.activeCrisis);
    if (msg.bayWindows !== undefined) applyBayWindowsDelta(w, msg.bayWindows);
    if (msg.coopWave !== undefined) {
      applyCoopWaveDelta(w, msg.coopWave);
      this.coopWave = w.coopWave ?? null;
    }
    if (msg.heatRoom !== undefined) {
      this.heatRoom = msg.heatRoom ? cloneHeatRoomState(msg.heatRoom) : null;
    }
    if (msg.commanderSquad !== undefined) {
      this.commanderSquad = msg.commanderSquad ? cloneCommanderSquadState(msg.commanderSquad) : null;
    }
    if (Array.isArray(msg.hazards)) {
      w.spills = msg.hazards;
      w.hazards = msg.hazards;
    }
    if (Array.isArray(msg.cones)) w.cones = new Set(msg.cones);
    if (Array.isArray(msg.bays)) w.bays = msg.bays;
    if (Array.isArray(msg.markers)) w.markers = msg.markers;

    const st = msg.stats;
    if (st) {
      if (st.shift) w.shift = st.shift;
      if (st.day) w.day = st.day;
      if (st.totals) w.totals = st.totals;
      if (typeof st.shiftTime === 'number') w.shiftTime = st.shiftTime;
      if (typeof st.rushUntil === 'number') w.rushUntil = st.rushUntil;
      if (Array.isArray(st.board)) this.board = st.board;
      if (Array.isArray(st.seriesAppend)) {
        appendSeries(w.valueSeries, st.seriesAppend);
        w.series = w.valueSeries;
      }
      if (Array.isArray(st.history)) w.history = st.history as unknown as DayHistoryEntry[];
      if (Array.isArray(st.hall)) {
        w.hallOfFame = st.hall as unknown as HallEntry[];
        w.hall = w.hallOfFame;
      }
      if (st.heat) w.heat = denseHeat(st.heat);
      if (Array.isArray(st.completedRuns)) {
        w.completedRuns = st.completedRuns as unknown as CompletedRunRecord[];
      }
    }
    if (msg.votes && typeof msg.votes === 'object') w.difficultyVotes = msg.votes;
    if (msg.floorOrders) {
      this.floorOrders = msg.floorOrders;
      this.floorOrdersAt = Date.now();
    }
    if (msg.hands && typeof msg.hands === 'object') {
      w.cards = mergeOwnHand(w.cards ?? {}, msg.hands as unknown as World['cards'], this.you?.clientId);
      w.hands = w.cards;
    }
    if (typeof msg.difficulty === 'string' && msg.difficulty in DIFFICULTY) {
      w.difficulty = msg.difficulty as World['difficulty'];
    }

    const incoming = (Array.isArray(msg.events) ? msg.events : []) as SimEvent[];
    if (incoming.length) {
      this.events = mergeEvents(this.events, incoming, EVENT_CAP);
      const brain = incoming.map(brainEntryFromEvent).filter((e): e is BrainLogEntry => !!e);
      if (brain.length) this.brainLog = mergeEvents(this.brainLog, brain, BRAIN_LOG_CAP);
      for (const ev of incoming) {
        if (ev.type === 'decision' && typeof ev.vid === 'string' && typeof ev.model === 'string') {
          const kind = (typeof ev.kind === 'string' ? ev.kind : 'contract') as VehicleDecision['kind'];
          const reason = ev.text.includes(']: ') ? ev.text.slice(ev.text.indexOf(']: ') + 3) : ev.text;
          const dec: VehicleDecision = {
            kind,
            model: ev.model,
            latencyMs: typeof ev.latencyMs === 'number' ? ev.latencyMs : 0,
            reason,
            t: ev.t,
          };
          this.side.decisions.set(ev.vid, dec);
          if (kind === 'cards') this.side.cardDecisions.set(ev.vid, dec);
          this.side.reasons.set(ev.vid, reason);
        }
      }
    }
    if (this.selectedVid && !this.vehicle(this.selectedVid)) this.selectedVid = null;
    this.changed();
    return incoming;
  }

  applyPresence(players: PresenceEntry[]): void {
    this.presence = players;
    if (this.you) {
      const me = players.find((p) => p.clientId === this.you!.clientId);
      if (me) {
        const nextName = me.name || this.you.name;
        const nextRole = me.role ?? this.you.role;
        if (me.vid !== this.you.vid || nextName !== this.you.name || nextRole !== this.you.role) {
          this.you = { ...this.you, vid: me.vid, name: nextName, role: nextRole };
          this.myVid = me.vid;
          if (me.vid && !this.selectedVid) this.selectedVid = me.vid;
        }
      }
    }
    this.syncPresenceWithVehicles();
    this.changed();
  }

  setQueue(queue: QueueStatus | null | undefined): void {
    if (!queue || queue.state === 'none' || queue.state === 'claimed') {
      this.queue = null;
    } else {
      this.queue = queue;
    }
    this.changed();
  }

  /**
   * Apply a server `runEvicted` broadcast:
   * - Record `evictedReason = msg.reason`
   * - Populate or update `ui.runEnd` with final stats from `msg`
   * - Transition local state to spectator (`you.role = 'spectator'`, `you.vid = null`, `myVid = null`, `dedicatedVid = null`)
   */
  applyRunEvicted(msg: RunEvictedMessage, fallbackDisplayName?: string | null): void {
    const vidStr = String(msg.vid);
    const me = this.vehicle(vidStr) ?? this.myVehicle();
    const currentName = fallbackDisplayName || this.you?.name || me?.driver || 'Swift-Pallet';
    const { baseName, runNumber } = parseRunDisplayName(currentName);
    const nextName = nextRunDisplayName(currentName);

    const deliveries = Math.round(msg.shipped);
    const finalScore = Math.round(msg.pts);
    const finalIncidents = Math.round(msg.incidents);
    const finalBestStreak = Math.round(msg.bestStreak);

    if (me && me.id === vidStr) {
      me.runPts = finalScore;
      me.sPts = Math.max(me.sPts ?? 0, finalScore);
      me.runDeliveries = deliveries;
      me.deliveries = Math.max(me.deliveries ?? 0, deliveries);
      me.sShipped = Math.max(me.sShipped ?? 0, deliveries);
      me.bestStreak = Math.max(me.bestStreak ?? 0, finalBestStreak);
      me.runIncidents = finalIncidents;
      me.runMode = msg.runMode;
      me.runFinished = true;
    }

    const onTime = me?.runOnTime ?? deliveries;
    const onTimePct = deliveries > 0 ? Math.min(100, Math.round((onTime / deliveries) * 100)) : 100;
    const elapsedMin = Math.max(1, (me?.runEndsAt ?? this.world.t) - (me?.runStartedAt ?? 0));
    const realMinutes = elapsedMin / 60;
    const ppm = Math.round((deliveries / Math.max(0.25, realMinutes)) * 10) / 10;

    const stats = selectRunEndRankStats(this.world, {
      vid: vidStr,
      currentName,
      baseName,
      runNumber,
      finalScore,
      deliveries,
      ppm,
      onTimePct,
      bestStreak: finalBestStreak,
      incidents: finalIncidents,
      runMode: msg.runMode,
      overrideMyRow: true,
      ensureMyRowPresent: true,
    });

    const hand =
      (this.you?.clientId ? this.world.cards?.[this.you.clientId] : undefined) ??
      (me?.controlledByClientId ? this.world.cards?.[me.controlledByClientId] : undefined) ??
      this.world.cards?.[vidStr] ??
      (me?.driver ? this.world.cards?.[me.driver] : undefined) ??
      this.myHand();
    const cardsDone = (hand?.cards ?? []).filter((c) => c.status === 'done').length;

    this.evictedReason = msg.reason;
    this.ui.helpOpen = false;

    const baseSummary: RunEndSummary = {
      playerName: currentName,
      basePlayerName: baseName,
      runNumber,
      nextRunName: nextName,
      vehicleId: vidStr,
      score: finalScore,
      deliveries,
      incidents: finalIncidents,
      nearMisses: me?.nearMisses ?? 0,
      nearMissStreak: me?.nearMissStreak,
      rank: stats.rank,
      totalVehicles: stats.totalVehicles,
      humanRank: stats.humanRank,
      totalHumanRuns: stats.totalHumanRuns,
      shift: shiftIndex(this.world.t) + 1,
      day: dayIndex(this.world.t) + 1,
      bestStreak: finalBestStreak,
      onTimePct,
      ppm,
      runMode: msg.runMode,
      reason: msg.reason,
      comboBest: me?.comboBest,
      fareTrips: me?.fareTrips,
      speedyTrips: me?.speedyTrips,
      cardsDone,
      previousRunPts: stats.previousRunPts,
      previousRunNumber: stats.previousRunNumber,
      bestRunPts: stats.bestRunPts,
      rivalNext: stats.rivalNext,
      aiBenchmark: stats.aiBenchmark,
      leaderboardRows: stats.leaderboardRows,
    };

    if (this.ui.runEnd) {
      this.ui.runEnd = {
        ...baseSummary,
        ...this.ui.runEnd,
        score: finalScore,
        deliveries,
        incidents: finalIncidents,
        bestStreak: finalBestStreak,
        runMode: msg.runMode,
        reason: msg.reason,
        cardsDone: this.ui.runEnd.cardsDone ?? cardsDone,
        leaderboardRows: this.ui.runEnd.leaderboardRows ?? stats.leaderboardRows,
        humanRank: this.ui.runEnd.humanRank ?? stats.humanRank,
        totalHumanRuns: this.ui.runEnd.totalHumanRuns ?? stats.totalHumanRuns,
        rivalNext: this.ui.runEnd.rivalNext ?? stats.rivalNext,
        aiBenchmark: this.ui.runEnd.aiBenchmark ?? stats.aiBenchmark,
        bestRunPts: Math.max(this.ui.runEnd.bestRunPts ?? 0, stats.bestRunPts),
      };
    } else {
      this.ui.runEnd = baseSummary;
    }

    this.ui.runEndDismissedVid = null;
    if (vidStr.startsWith('DRV-') || me?.isPlayerVehicle) {
      this.world.vehicles = this.world.vehicles.filter((v) => v.id !== vidStr);
    }
    if (this.you) {
      this.you = { ...this.you, role: 'spectator', vid: null };
    }
    this.myVid = null;
    this.dedicatedVid = null;
    this.changed();
  }

  setBrainHealth(msg: BrainHealthMessage): void {
    this.brainHealth = msg;
    this.changed();
  }

  setPhase(info: PhaseInfo): void {
    this.phaseInfo = info;
    this.world.phase = info.phase;
    this.changed();
  }

  setConn(status: ConnStatus, text = ''): void {
    this.conn = { status, text };
    this.changed();
  }

  select(vid: string | null): void {
    this.selectedVid = vid;
    this.changed();
  }

  setA2ui(msg: A2uiScreenMessage | null): void {
    this.activeA2ui = msg;
    this.changed();
  }
}
