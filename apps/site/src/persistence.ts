import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';
import { PubSub, type Message, type Subscription } from '@google-cloud/pubsub';
import type { ArmorReasonCode } from '@warehouse/armor';
import {
  CommanderLeaderboardEntrySchema,
  CoopHallEntrySchema,
  DAILY_SCORE_TTL_DAYS,
  GEMINI_DECISION_MODEL,
  GEMINI_DECISION_PRICE_PER_M_TOKENS,
  GEMINI_FLASH_LITE_PRICE_PER_M_TOKENS,
  addDays,
  dayKeyToMs,
  type CommanderLeaderboardEntry,
  type CoopHallEntry,
  type CosmeticLoadout,
  type DailyScoreDoc,
  type DecisionKind,
  type Phase,
  type SiteId,
  type Transfer,
} from '@warehouse/protocol';
import type { WorldSnapshotV5 } from '@warehouse/sim';
import type { BrainHealth } from './brain.js';
import {
  COOP_HALL_MAX_ENTRIES,
  FirestoreCoopHallStore,
  MemoryCoopHallStore,
  type FirestoreLike,
} from './coopHall.js';

export type SitePhase = Phase;
export type WorldSnapshot = WorldSnapshotV5;

export const AGENT_DAILY_BUDGET_USD =
  Number(process.env.AGENT_DAILY_BUDGET_USD) > 0
    ? Number(process.env.AGENT_DAILY_BUDGET_USD)
    : 10;
export const NL_COMMAND_DAILY_BUDGET_USD =
  Number(process.env.NL_COMMAND_DAILY_BUDGET_USD) > 0
    ? Number(process.env.NL_COMMAND_DAILY_BUDGET_USD)
    : 1.5;
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const JOURNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface SiteHeartbeatDoc {
  siteId: SiteId;
  url: string;
  region: string;
  phase: SitePhase;
  players: number;
  spectators: number;
  agents: number;
  maxDrivers: number;
  backlog: number;
  revenue: number;
  shipped: number;
  streak: number;
  difficulty: number;
  tier?: number;
  driverClientIds?: string[];
  /** Active Shift Commander clientIds currently commanding a squad on this shard. */
  commanderClientIds?: string[];
  /** Connected BYO external agent clientIds currently holding driver seats on this shard. */
  externalAgentClientIds?: string[];
  /** Recent BYO external agent clean disconnects/evictions, pruned after 60s (stored as array so Firestore merge replaces it atomically). */
  recentExternalDisconnects?: Array<{ id: string; at: number }>;
  brainHealth: BrainHealth;
  updatedAt: number;
}

export interface HallOfFameEntry {
  id: string;
  siteId: SiteId;
  shift: number;
  revenue: number;
  shipped: number;
  L0: number;
  streak: number;
  difficulty: number;
  topDriverName: string | null;
  topDriverScore: number;
  createdAt: number;
}

export interface PlayerProfileDoc {
  clientId: string;
  name: string;
  isBot: boolean;
  /** True for BYO external agents joined via `/api/agents/join` (populates Agent League). */
  externalAgent?: boolean;
  /** Self-declared model/runtime label for external agents. */
  agentModel?: string;
  totalDeliveries: number;
  totalScore: number;
  bestBlitzPts?: number;
  /** Best pallets-per-real-minute of a run (sim `computeDriverPpm`). */
  ppm?: number;
  shiftsPlayed: number;
  /** Lifetime zero-incident completed human runs (`runIncidents === 0 && runDeliveries > 0`). */
  cleanShifts?: number;
  /** Lifetime best delivery streak across runs. */
  bestStreak?: number;
  /** Lifetime Perfect Rack Lifts completed. */
  perfectLifts?: number;
  /** Lifetime near-miss boosts earned. */
  nearMisses?: number;
  /** Lifetime express cross-docks completed. */
  crossDocks?: number;
  /** Lifetime floor crises completed while actively driving. */
  crisesCompleted?: number;
  /** Stored Floor Trial stars earned across trial levels. */
  trialStars?: number;
  /** Canonical base site IDs (e.g. `den-1`, `slc-2`, `phx-3`, `abq-4`) completed with >= 3 deliveries in a run. */
  sitesCompleted?: string[];
  /** Server-sanitized equipped cosmetic loadout. */
  equippedCosmetics?: CosmeticLoadout;
  lastSiteId: SiteId;
  updatedAt: number;
}

export type PlayerProfile = PlayerProfileDoc;

export interface DecisionJournalEntry {
  id: string;
  siteId: SiteId;
  reqId: number;
  agentId: number;
  agentName: string;
  kind: DecisionKind;
  promptSummary: string;
  decision: Record<string, unknown> | null;
  note: string;
  model: string;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  output?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  error?: string;
  createdAt: number;
  expireAt: number;
}

export interface ArmorJournalEntry {
  id: string;
  siteId: SiteId;
  clientId: string;
  ipHash: string;
  code: ArmorReasonCode;
  layer: string;
  strikes: number;
  muted: boolean;
  mutedUntil?: number;
  inputPreview: string;
  createdAt: number;
  expireAt: number;
}

export interface BudgetDayDoc {
  date: string;
  agentSpentUsd: number;
  nlCommandSpentUsd: number;
  agentCapUsd: number;
  nlCommandCapUsd: number;
  agentTokensIn: number;
  agentTokensOut: number;
  nlTokensIn: number;
  nlTokensOut: number;
  agentCalls: number;
  nlCalls: number;
  updatedAt: number;
}

export function formatUtcDateKey(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function positiveEnvNumber(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** USD per 1M input tokens (`GEMINI_PRICE_INPUT_PER_M`, default Vertex list price $0.30). */
export const GEMINI_PRICE_INPUT_PER_M = positiveEnvNumber(
  'GEMINI_PRICE_INPUT_PER_M',
  GEMINI_FLASH_LITE_PRICE_PER_M_TOKENS.input,
);
/** USD per 1M output tokens (`GEMINI_PRICE_OUTPUT_PER_M`, default Vertex list price $2.50). */
export const GEMINI_PRICE_OUTPUT_PER_M = positiveEnvNumber(
  'GEMINI_PRICE_OUTPUT_PER_M',
  GEMINI_FLASH_LITE_PRICE_PER_M_TOKENS.output,
);

/**
 * Estimates Gemini 3.5 Flash-Lite cost in USD from input/output token counts at
 * `GEMINI_PRICE_INPUT_PER_M` / `GEMINI_PRICE_OUTPUT_PER_M` (default $0.30 / $2.50 per 1M),
 * with a minimum floor of $0.000005 per call.
 */
export function estimateGeminiFlashCostUsd(tokensIn: number, tokensOut: number): number {
  const raw =
    (Math.max(0, tokensIn) * GEMINI_PRICE_INPUT_PER_M +
      Math.max(0, tokensOut) * GEMINI_PRICE_OUTPUT_PER_M) /
    1_000_000;
  return Math.max(0.000005, raw);
}

/**
 * Estimates `gemini-decision-2` cost in USD ($0.10 / 1M input tokens, $0 output tokens).
 */
export function estimateGeminiDecisionCostUsd(tokensIn: number): number {
  const raw = (Math.max(0, tokensIn) * GEMINI_DECISION_PRICE_PER_M_TOKENS.input) / 1_000_000;
  return Math.max(0.000001, raw);
}

export function estimateModelCallCostUsd(
  model: string | undefined,
  tokensIn: number,
  tokensOut: number,
): number {
  if (model && (model.includes(GEMINI_DECISION_MODEL) || model.includes('gemini-decision-'))) {
    return estimateGeminiDecisionCostUsd(tokensIn);
  }
  return estimateGeminiFlashCostUsd(tokensIn, tokensOut);
}

export interface PersistenceStore {
  writeHeartbeat(doc: SiteHeartbeatDoc): Promise<void>;
  getHeartbeats(): Promise<SiteHeartbeatDoc[]>;
  saveSnapshot(siteId: SiteId, snapshot: WorldSnapshot, nowMs?: number): Promise<void>;
  loadLatestSnapshot(siteId: SiteId, maxAgeMs?: number, nowMs?: number): Promise<WorldSnapshot | null>;
  recordHallOfFame(entry: HallOfFameEntry): Promise<void>;
  getHallOfFame(limit?: number): Promise<HallOfFameEntry[]>;
  upsertPlayerStats(stats: PlayerProfileDoc): Promise<void>;
  getPlayerStats(clientId: string): Promise<PlayerProfileDoc | null>;
  /** Persist a server-sanitized cosmetic loadout onto `players/{clientId}` without clobbering lifetime stats. */
  savePlayerCosmetics?(
    clientId: string,
    cosmetics: CosmeticLoadout,
    nowMs?: number,
  ): Promise<void>;
  appendDecisionJournal(siteId: SiteId, entry: DecisionJournalEntry): Promise<void>;
  appendArmorJournal(siteId: SiteId, entry: ArmorJournalEntry): Promise<void>;
  getJournal(
    siteId: SiteId,
    limit?: number,
  ): Promise<{ decisions: DecisionJournalEntry[]; armor: ArmorJournalEntry[] }>;
  checkBudget(
    category: 'agent' | 'nlCommand',
    nowMs?: number,
  ): Promise<{ allowed: boolean; spentUsd: number; capUsd: number }>;
  recordUsage(
    category: 'agent' | 'nlCommand',
    tokensIn: number,
    tokensOut: number,
    costUsd?: number,
    nowMs?: number,
  ): Promise<BudgetDayDoc>;
  getBudget(nowMs?: number): Promise<BudgetDayDoc>;
  setBudgetForTesting(overrides: Partial<BudgetDayDoc>, nowMs?: number): Promise<void>;
  publishTransfer(transfer: Transfer): Promise<string>;
  /**
   * Starts a streaming pull on this site's filtered transfer subscription. `onTransfer`
   * receives each decoded JSON payload and returns `true` to ack (applied, duplicate or
   * permanently invalid) or `false` to nack for redelivery. Returns a stop function.
   * Pull (instead of push) means queued transfers never wake a scaled-to-zero shard; they
   * wait in the subscription until the shard next boots for a human.
   */
  subscribeTransfers?(siteId: SiteId, onTransfer: (payload: unknown) => boolean): () => Promise<void>;
  /** Flush any locally buffered budget usage to durable storage (no-op for in-memory stores). */
  flushUsage?(): Promise<void>;
  /**
   * Record a finished Daily Shift run. Keeps only the player's best score for the day; returns
   * true when this run became (or tied) the stored best.
   */
  recordDailyScore?(doc: DailyScoreDoc): Promise<boolean>;
  /** Persist a validated Daily Shift ghost track onto `daily/{dayKey}/daily_scores/{clientId}`. */
  saveDailyGhostTrack?(
    dayKey: string,
    clientId: string,
    record: {
      publicId: string;
      name: string;
      pts: number;
      deliveries: number;
      track: string;
      updatedAt: number;
    },
  ): Promise<{ saved: boolean }>;
  /** Persist a completed Co-Op Shift Quota wave run into `coop_hall`. */
  recordCoopHallEntry?(entry: CoopHallEntry): Promise<CoopHallEntry>;
  /** List top Co-Op Shift Quota Hall of Fame entries. */
  listCoopHall?(limit?: number, siteId?: SiteId): Promise<CoopHallEntry[]>;
  /** Atomically record a Shift Commander best score into `commander_scores/{clientId}`. */
  recordCommanderScore?(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<{ improved: boolean; best: CommanderLeaderboardEntry }>;
  /** List top Shift Commander League scores. */
  getCommanderLeaderboard?(limit?: number, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]>;
}

/** Higher Commander score first; ties break by ordersPerHr, onTimePct, fewer incidents, earlier endedAt. */
function compareCommanderBest(a: CommanderLeaderboardEntry, b: CommanderLeaderboardEntry): number {
  return (
    b.score - a.score ||
    b.ordersPerHr - a.ordersPerHr ||
    b.onTimePct - a.onTimePct ||
    (a.incidents ?? 0) - (b.incidents ?? 0) ||
    (a.endedAt ?? 0) - (b.endedAt ?? 0)
  );
}

/** A higher score wins; ties keep the earlier run. */
export function isBetterDailyScore(next: DailyScoreDoc, prev: DailyScoreDoc | null | undefined): boolean {
  return !prev || next.pts > prev.pts;
}

/** How often buffered Gemini usage is written to the shared budget doc. */
export const BUDGET_FLUSH_INTERVAL_MS = 10_000;
/** Max age of the cached shared budget doc before `checkBudget` refreshes it in the background. */
export const BUDGET_CACHE_TTL_MS = 10_000;

interface UsageDelta {
  agentSpentUsd: number;
  agentTokensIn: number;
  agentTokensOut: number;
  agentCalls: number;
  nlCommandSpentUsd: number;
  nlTokensIn: number;
  nlTokensOut: number;
  nlCalls: number;
}

function emptyDelta(): UsageDelta {
  return {
    agentSpentUsd: 0,
    agentTokensIn: 0,
    agentTokensOut: 0,
    agentCalls: 0,
    nlCommandSpentUsd: 0,
    nlTokensIn: 0,
    nlTokensOut: 0,
    nlCalls: 0,
  };
}

function emptyBudgetDoc(key: string, nowMs: number): BudgetDayDoc {
  return {
    date: key,
    agentSpentUsd: 0,
    nlCommandSpentUsd: 0,
    agentCapUsd: AGENT_DAILY_BUDGET_USD,
    nlCommandCapUsd: NL_COMMAND_DAILY_BUDGET_USD,
    agentTokensIn: 0,
    agentTokensOut: 0,
    nlTokensIn: 0,
    nlTokensOut: 0,
    agentCalls: 0,
    nlCalls: 0,
    updatedAt: nowMs,
  };
}

export interface InMemoryPublishedTransfer {
  messageId: string;
  transfer: Transfer;
  attributes: {
    toSite: SiteId;
    fromSite: SiteId;
  };
  publishedAt: number;
}

export class InMemoryPersistenceStore implements PersistenceStore {
  private readonly heartbeats = new Map<SiteId, SiteHeartbeatDoc>();
  private readonly snapshots = new Map<SiteId, { snapshot: WorldSnapshot; updatedAt: number }>();
  private readonly hallOfFame: HallOfFameEntry[] = [];
  private readonly players = new Map<string, PlayerProfileDoc>();
  /** Daily scores keyed by `${dayKey}/${clientId}`. */
  public readonly dailyScores = new Map<string, DailyScoreDoc>();
  /** Daily ghost tracks keyed by `${dayKey}/${clientId}`. */
  public readonly dailyGhosts = new Map<
    string,
    { publicId: string; name: string; pts: number; deliveries: number; track: string; updatedAt: number }
  >();
  /** Co-Op Hall of Fame store (`coop_hall`). */
  public readonly coopHall = new MemoryCoopHallStore();
  /** Shift Commander League best scores keyed by `clientId`. */
  public readonly commanderScores = new Map<string, CommanderLeaderboardEntry>();
  private readonly decisionJournals = new Map<SiteId, DecisionJournalEntry[]>();
  private readonly armorJournals = new Map<SiteId, ArmorJournalEntry[]>();
  private readonly budgets = new Map<string, BudgetDayDoc>();
  public readonly publishedTransfers: InMemoryPublishedTransfer[] = [];
  private transferSeq = 1;
  private readonly onTransferPublished?: (transfer: Transfer) => void | Promise<void>;

  constructor(opts?: { onTransferPublished?: (transfer: Transfer) => void | Promise<void> }) {
    this.onTransferPublished = opts?.onTransferPublished;
  }

  private getOrCreateBudgetDoc(nowMs: number = Date.now()): BudgetDayDoc {
    const key = formatUtcDateKey(nowMs);
    let doc = this.budgets.get(key);
    if (!doc) {
      doc = {
        date: key,
        agentSpentUsd: 0,
        nlCommandSpentUsd: 0,
        agentCapUsd: AGENT_DAILY_BUDGET_USD,
        nlCommandCapUsd: NL_COMMAND_DAILY_BUDGET_USD,
        agentTokensIn: 0,
        agentTokensOut: 0,
        nlTokensIn: 0,
        nlTokensOut: 0,
        agentCalls: 0,
        nlCalls: 0,
        updatedAt: nowMs,
      };
      this.budgets.set(key, doc);
    }
    return doc;
  }

  async writeHeartbeat(doc: SiteHeartbeatDoc): Promise<void> {
    this.heartbeats.set(doc.siteId, { ...doc });
  }

  async getHeartbeats(): Promise<SiteHeartbeatDoc[]> {
    return Array.from(this.heartbeats.values());
  }

  async saveSnapshot(
    siteId: SiteId,
    snapshot: WorldSnapshot,
    nowMs: number = Date.now(),
  ): Promise<void> {
    this.snapshots.set(siteId, {
      snapshot: structuredClone(snapshot),
      updatedAt: nowMs,
    });
  }

  async loadLatestSnapshot(
    siteId: SiteId,
    maxAgeMs: number = SNAPSHOT_MAX_AGE_MS,
    nowMs: number = Date.now(),
  ): Promise<WorldSnapshot | null> {
    const entry = this.snapshots.get(siteId);
    if (!entry) return null;
    if (nowMs - entry.updatedAt > maxAgeMs) {
      return null;
    }
    return structuredClone(entry.snapshot);
  }

  async recordHallOfFame(entry: HallOfFameEntry): Promise<void> {
    this.hallOfFame.unshift({ ...entry });
    if (this.hallOfFame.length > 100) {
      this.hallOfFame.length = 100;
    }
  }

  async getHallOfFame(limit = 20): Promise<HallOfFameEntry[]> {
    return this.hallOfFame.slice(0, limit);
  }

  async upsertPlayerStats(stats: PlayerProfileDoc): Promise<void> {
    this.players.set(stats.clientId, {
      ...stats,
      ...(stats.sitesCompleted ? { sitesCompleted: [...stats.sitesCompleted] } : {}),
      ...(stats.equippedCosmetics ? { equippedCosmetics: { ...stats.equippedCosmetics } } : {}),
    });
  }

  async getPlayerStats(clientId: string): Promise<PlayerProfileDoc | null> {
    const doc = this.players.get(clientId);
    if (!doc) return null;
    return {
      ...doc,
      ...(doc.sitesCompleted ? { sitesCompleted: [...doc.sitesCompleted] } : {}),
      ...(doc.equippedCosmetics ? { equippedCosmetics: { ...doc.equippedCosmetics } } : {}),
    };
  }

  async savePlayerCosmetics(
    clientId: string,
    cosmetics: CosmeticLoadout,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const existing = this.players.get(clientId);
    if (existing) {
      this.players.set(clientId, {
        ...existing,
        equippedCosmetics: { ...cosmetics },
        updatedAt: nowMs,
      });
      return;
    }
    this.players.set(clientId, {
      clientId,
      name: '',
      isBot: false,
      totalDeliveries: 0,
      totalScore: 0,
      shiftsPlayed: 0,
      equippedCosmetics: { ...cosmetics },
      lastSiteId: 'den-1',
      updatedAt: nowMs,
    });
  }

  async recordDailyScore(doc: DailyScoreDoc): Promise<boolean> {
    const key = `${doc.dayKey}/${doc.clientId}`;
    if (!isBetterDailyScore(doc, this.dailyScores.get(key))) return false;
    this.dailyScores.set(key, { ...doc });
    return true;
  }

  async saveDailyGhostTrack(
    dayKey: string,
    clientId: string,
    record: {
      publicId: string;
      name: string;
      pts: number;
      deliveries: number;
      track: string;
      updatedAt: number;
    },
  ): Promise<{ saved: boolean }> {
    const key = `${dayKey}/${clientId}`;
    const prevGhost = this.dailyGhosts.get(key);
    const prevScore = this.dailyScores.get(key);
    const bestPrevPts = Math.max(prevGhost?.pts ?? -1, prevScore?.pts ?? -1);
    if (bestPrevPts >= 0 && record.pts < bestPrevPts) {
      return { saved: false };
    }
    this.dailyGhosts.set(key, { ...record });
    return { saved: true };
  }

  async recordCoopHallEntry(entry: CoopHallEntry): Promise<CoopHallEntry> {
    const validated = CoopHallEntrySchema.parse(entry);
    return this.coopHall.saveEntry(validated, COOP_HALL_MAX_ENTRIES);
  }

  async listCoopHall(limit = 10, siteId?: SiteId): Promise<CoopHallEntry[]> {
    return this.coopHall.listEntries({ limit, ...(siteId ? { siteId } : {}) });
  }

  async recordCommanderScore(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<{ improved: boolean; best: CommanderLeaderboardEntry }> {
    const validated = CommanderLeaderboardEntrySchema.parse(entry);
    const { rank: _ignored, ...clean } = validated;
    const prev = this.commanderScores.get(clientId);
    if (prev && compareCommanderBest(prev, clean) <= 0) {
      if (prev.name !== clean.name) {
        const updated = { ...prev, name: clean.name };
        this.commanderScores.set(clientId, updated);
        return { improved: false, best: { ...updated } };
      }
      return { improved: false, best: { ...prev } };
    }
    this.commanderScores.set(clientId, clean);
    return { improved: true, best: { ...clean } };
  }

  async getCommanderLeaderboard(limit = 20, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]> {
    const rows = [...this.commanderScores.values()]
      .filter((r) => !siteId || r.siteId === siteId)
      .sort(compareCommanderBest)
      .slice(0, Math.max(1, limit))
      .map((r, i) => ({ ...r, rank: i + 1 }));
    return rows;
  }

  async appendDecisionJournal(siteId: SiteId, entry: DecisionJournalEntry): Promise<void> {
    let list = this.decisionJournals.get(siteId);
    if (!list) {
      list = [];
      this.decisionJournals.set(siteId, list);
    }
    list.unshift({ ...entry });
    if (list.length > 200) list.length = 200;
  }

  async appendArmorJournal(siteId: SiteId, entry: ArmorJournalEntry): Promise<void> {
    let list = this.armorJournals.get(siteId);
    if (!list) {
      list = [];
      this.armorJournals.set(siteId, list);
    }
    list.unshift({ ...entry });
    if (list.length > 200) list.length = 200;
  }

  async getJournal(
    siteId: SiteId,
    limit = 40,
  ): Promise<{ decisions: DecisionJournalEntry[]; armor: ArmorJournalEntry[] }> {
    const decisions = (this.decisionJournals.get(siteId) ?? []).slice(0, limit);
    const armor = (this.armorJournals.get(siteId) ?? []).slice(0, limit);
    return { decisions, armor };
  }

  async checkBudget(
    category: 'agent' | 'nlCommand',
    nowMs: number = Date.now(),
  ): Promise<{ allowed: boolean; spentUsd: number; capUsd: number }> {
    const doc = this.getOrCreateBudgetDoc(nowMs);
    if (category === 'agent') {
      return {
        allowed: doc.agentSpentUsd < doc.agentCapUsd,
        spentUsd: doc.agentSpentUsd,
        capUsd: doc.agentCapUsd,
      };
    }
    return {
      allowed: doc.nlCommandSpentUsd < doc.nlCommandCapUsd,
      spentUsd: doc.nlCommandSpentUsd,
      capUsd: doc.nlCommandCapUsd,
    };
  }

  /** Usage is written synchronously in memory; nothing is ever buffered. */
  async flushUsage(): Promise<void> {}

  async recordUsage(
    category: 'agent' | 'nlCommand',
    tokensIn: number,
    tokensOut: number,
    costUsd?: number,
    nowMs: number = Date.now(),
  ): Promise<BudgetDayDoc> {
    const doc = this.getOrCreateBudgetDoc(nowMs);
    const deltaUsd = costUsd ?? estimateGeminiFlashCostUsd(tokensIn, tokensOut);
    if (category === 'agent') {
      doc.agentSpentUsd = Number((doc.agentSpentUsd + deltaUsd).toFixed(6));
      doc.agentTokensIn += Math.max(0, tokensIn);
      doc.agentTokensOut += Math.max(0, tokensOut);
      doc.agentCalls += 1;
    } else {
      doc.nlCommandSpentUsd = Number((doc.nlCommandSpentUsd + deltaUsd).toFixed(6));
      doc.nlTokensIn += Math.max(0, tokensIn);
      doc.nlTokensOut += Math.max(0, tokensOut);
      doc.nlCalls += 1;
    }
    doc.updatedAt = nowMs;
    return { ...doc };
  }

  async getBudget(nowMs: number = Date.now()): Promise<BudgetDayDoc> {
    return { ...this.getOrCreateBudgetDoc(nowMs) };
  }

  async setBudgetForTesting(
    overrides: Partial<BudgetDayDoc>,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const doc = this.getOrCreateBudgetDoc(nowMs);
    Object.assign(doc, overrides);
  }

  async publishTransfer(transfer: Transfer): Promise<string> {
    const messageId = `msg-${this.transferSeq++}`;
    this.publishedTransfers.push({
      messageId,
      transfer: structuredClone(transfer),
      attributes: {
        toSite: transfer.toSite,
        fromSite: transfer.fromSite,
      },
      publishedAt: Date.now(),
    });
    if (this.onTransferPublished) {
      await this.onTransferPublished(transfer);
    }
    return messageId;
  }
}

export interface CloudPersistenceOptions {
  projectId?: string;
  suffix?: string;
  transfersTopic?: string;
  firestore?: Firestore;
  pubsub?: PubSub;
  /** Budget usage flush cadence (default `BUDGET_FLUSH_INTERVAL_MS`); `0` disables the timer. */
  budgetFlushIntervalMs?: number;
  /** Budget doc cache TTL (default `BUDGET_CACHE_TTL_MS`). */
  budgetCacheTtlMs?: number;
}

export class CloudPersistenceStore implements PersistenceStore {
  private readonly db: Firestore;
  private readonly pubsub: PubSub;
  private readonly suffix: string;
  private readonly transfersTopic: string;
  private readonly fallback = new InMemoryPersistenceStore();
  private readonly coopHallStore: FirestoreCoopHallStore;
  private readonly budgetFlushIntervalMs: number;
  private readonly budgetCacheTtlMs: number;
  /** Usage recorded locally but not yet written to Firestore, keyed by UTC day. */
  private readonly pendingUsage = new Map<string, UsageDelta>();
  /** Usage currently being written (still counted by `checkBudget` until it lands in the cache). */
  private readonly flushingUsage = new Map<string, UsageDelta>();
  /** Last shared budget doc read from Firestore (all instances' flushed spend). */
  private budgetCache: { key: string; doc: BudgetDayDoc; fetchedAtMs: number } | null = null;
  private budgetRefresh: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushInFlight: Promise<void> | null = null;

  constructor(opts: CloudPersistenceOptions = {}) {
    this.budgetFlushIntervalMs = opts.budgetFlushIntervalMs ?? BUDGET_FLUSH_INTERVAL_MS;
    this.budgetCacheTtlMs = opts.budgetCacheTtlMs ?? BUDGET_CACHE_TTL_MS;
    const projectId = opts.projectId ?? process.env.GCP_PROJECT_ID ?? 'davenporter-freightfloor';
    this.suffix = opts.suffix ?? process.env.SUFFIX ?? '';
    this.transfersTopic =
      opts.transfersTopic ?? process.env.TRANSFERS_TOPIC ?? `site-transfers${this.suffix}`;
    this.db = opts.firestore ?? new Firestore({ projectId, ignoreUndefinedProperties: true });
    this.pubsub = opts.pubsub ?? new PubSub({ projectId });
    this.coopHallStore = new FirestoreCoopHallStore({
      firestore: this.db as unknown as FirestoreLike,
      suffix: this.suffix,
    });
  }

  private colName(base: string): string {
    return `${base}${this.suffix}`;
  }

  async writeHeartbeat(doc: SiteHeartbeatDoc): Promise<void> {
    await this.fallback.writeHeartbeat(doc);
    await this.db
      .collection(this.colName('sites'))
      .doc(doc.siteId)
      .set(
        {
          ...doc,
          id: doc.siteId,
          drivers: doc.players,
          tier: doc.tier ?? 0,
          state: doc.phase === 'break' ? 'break' : 'live',
          driverClientIds: doc.driverClientIds ?? [],
          commanderClientIds: doc.commanderClientIds ?? [],
          externalAgentClientIds: doc.externalAgentClientIds ?? [],
          recentExternalDisconnects: doc.recentExternalDisconnects ?? [],
        },
        { merge: true },
      );
  }

  async getHeartbeats(): Promise<SiteHeartbeatDoc[]> {
    const snap = await this.db.collection(this.colName('sites')).get();
    return snap.docs.map((d) => d.data() as SiteHeartbeatDoc);
  }

  async saveSnapshot(
    siteId: SiteId,
    snapshot: WorldSnapshot,
    nowMs: number = Date.now(),
  ): Promise<void> {
    await this.fallback.saveSnapshot(siteId, snapshot, nowMs);
    await this.db
      .collection(this.colName('sites'))
      .doc(siteId)
      .collection('snapshots')
      .doc('latest')
      .set({
        siteId,
        updatedAt: nowMs,
        payloadJson: JSON.stringify(snapshot),
      });
  }

  async loadLatestSnapshot(
    siteId: SiteId,
    maxAgeMs: number = SNAPSHOT_MAX_AGE_MS,
    nowMs: number = Date.now(),
  ): Promise<WorldSnapshot | null> {
    const doc = await this.db
      .collection(this.colName('sites'))
      .doc(siteId)
      .collection('snapshots')
      .doc('latest')
      .get();
    if (!doc.exists) return null;
    const data = doc.data() as { updatedAt?: number; payloadJson?: string } | undefined;
    if (!data || !data.payloadJson || typeof data.updatedAt !== 'number') return null;
    if (nowMs - data.updatedAt > maxAgeMs) return null;
    return JSON.parse(data.payloadJson) as WorldSnapshot;
  }

  async recordHallOfFame(entry: HallOfFameEntry): Promise<void> {
    await this.fallback.recordHallOfFame(entry);
    await this.db.collection(this.colName('hallOfFame')).doc(entry.id).set(entry);
  }

  async getHallOfFame(limit = 20): Promise<HallOfFameEntry[]> {
    const snap = await this.db
      .collection(this.colName('hallOfFame'))
      .orderBy('revenue', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as HallOfFameEntry);
  }

  async upsertPlayerStats(stats: PlayerProfileDoc): Promise<void> {
    await this.fallback.upsertPlayerStats(stats);
    await this.db.collection(this.colName('players')).doc(stats.clientId).set(stats, {
      merge: true,
    });
    if (stats.externalAgent) {
      await this.db.collection(this.colName('agent_players')).doc(stats.clientId).set(stats, {
        merge: true,
      });
    }
  }

  async getPlayerStats(clientId: string): Promise<PlayerProfileDoc | null> {
    const doc = await this.db.collection(this.colName('players')).doc(clientId).get();
    if (!doc.exists) return null;
    return doc.data() as PlayerProfileDoc;
  }

  async savePlayerCosmetics(
    clientId: string,
    cosmetics: CosmeticLoadout,
    nowMs: number = Date.now(),
  ): Promise<void> {
    await this.fallback.savePlayerCosmetics(clientId, cosmetics, nowMs);
    await this.db
      .collection(this.colName('players'))
      .doc(clientId)
      .set(
        {
          clientId,
          equippedCosmetics: { ...cosmetics },
          updatedAt: nowMs,
        },
        { merge: true },
      );
  }

  async recordDailyScore(doc: DailyScoreDoc): Promise<boolean> {
    const ref = this.db
      .collection(this.colName('daily'))
      .doc(doc.dayKey)
      .collection('daily_scores')
      .doc(doc.clientId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? (snap.data() as DailyScoreDoc) : null;
      if (!isBetterDailyScore(doc, prev)) return false;
      // `expireAt` is a Firestore Timestamp so the `daily_scores` TTL policy can delete it.
      tx.set(ref, { ...doc, expireAt: Timestamp.fromMillis(doc.expireAt) });
      return true;
    });
  }

  async saveDailyGhostTrack(
    dayKey: string,
    clientId: string,
    record: {
      publicId: string;
      name: string;
      pts: number;
      deliveries: number;
      track: string;
      updatedAt: number;
    },
  ): Promise<{ saved: boolean }> {
    const ref = this.db
      .collection(this.colName('daily'))
      .doc(dayKey)
      .collection('daily_scores')
      .doc(clientId);
    const expireAtMs = dayKeyToMs(addDays(dayKey, DAILY_SCORE_TTL_DAYS));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? (snap.data() as { pts?: number; deliveries?: number }) : null;
      if (prev && typeof prev.pts === 'number' && record.pts < prev.pts) {
        return { saved: false };
      }
      tx.set(
        ref,
        {
          dayKey,
          clientId,
          publicId: record.publicId,
          name: record.name,
          pts: Math.round(record.pts),
          deliveries: Math.max(
            record.deliveries,
            prev && prev.pts === record.pts && typeof prev.deliveries === 'number'
              ? prev.deliveries
              : 0,
          ),
          track: record.track,
          updatedAt: record.updatedAt,
          expireAt: Timestamp.fromMillis(expireAtMs),
        },
        { merge: true },
      );
      return { saved: true };
    });
  }

  async recordCoopHallEntry(entry: CoopHallEntry): Promise<CoopHallEntry> {
    const validated = CoopHallEntrySchema.parse(entry);
    return this.coopHallStore.saveEntry(validated, COOP_HALL_MAX_ENTRIES);
  }

  async listCoopHall(limit = 10, siteId?: SiteId): Promise<CoopHallEntry[]> {
    return this.coopHallStore.listEntries({ limit, ...(siteId ? { siteId } : {}) });
  }

  async recordCommanderScore(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<{ improved: boolean; best: CommanderLeaderboardEntry }> {
    const validated = CommanderLeaderboardEntrySchema.parse(entry);
    const { rank: _ignored, ...clean } = validated;
    const ref = this.db.collection(this.colName('commander_scores')).doc(clientId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const rawPrev = snap.exists ? snap.data() : null;
      const parsedPrev = rawPrev ? CommanderLeaderboardEntrySchema.safeParse(rawPrev) : null;
      const prev = parsedPrev?.success ? parsedPrev.data : null;
      if (prev && compareCommanderBest(prev, clean) <= 0) {
        if (prev.name !== clean.name) {
          tx.set(ref, { name: clean.name }, { merge: true });
        }
        return { improved: false, best: { ...prev, name: clean.name } };
      }
      tx.set(ref, { ...clean });
      return { improved: true, best: { ...clean } };
    });
  }

  async getCommanderLeaderboard(limit = 20, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const fetchLimit = siteId ? Math.min(250, Math.max(safeLimit * 4, 40)) : safeLimit;
    const snap = await this.db
      .collection(this.colName('commander_scores'))
      .orderBy('score', 'desc')
      .limit(fetchLimit)
      .get();
    const rows: CommanderLeaderboardEntry[] = [];
    for (const doc of snap.docs) {
      const parsed = CommanderLeaderboardEntrySchema.safeParse(doc.data());
      if (!parsed.success) continue;
      if (siteId && parsed.data.siteId !== siteId) continue;
      rows.push(parsed.data);
    }
    rows.sort(compareCommanderBest);
    return rows.slice(0, safeLimit).map((r, i) => ({ ...r, rank: i + 1 }));
  }

  async appendDecisionJournal(siteId: SiteId, entry: DecisionJournalEntry): Promise<void> {
    await this.fallback.appendDecisionJournal(siteId, entry);
    await this.db
      .collection(this.colName('sites'))
      .doc(siteId)
      .collection('journal')
      .doc(entry.id)
      .set({
        ...entry,
        entryType: 'decision',
        expireAt: Timestamp.fromMillis(entry.expireAt),
      });
  }

  async appendArmorJournal(siteId: SiteId, entry: ArmorJournalEntry): Promise<void> {
    await this.fallback.appendArmorJournal(siteId, entry);
    await this.db
      .collection(this.colName('sites'))
      .doc(siteId)
      .collection('journal')
      .doc(entry.id)
      .set({
        ...entry,
        entryType: 'armor',
        expireAt: Timestamp.fromMillis(entry.expireAt),
      });
  }

  async getJournal(
    siteId: SiteId,
    limit = 40,
  ): Promise<{ decisions: DecisionJournalEntry[]; armor: ArmorJournalEntry[] }> {
    return this.fallback.getJournal(siteId, limit);
  }

  /**
   * Budget check against the cached shared doc plus this instance's unflushed delta. No
   * Firestore read on the hot path: a stale cache is refreshed in the background; only the
   * very first check of a day (no cache yet) awaits the read.
   */
  async checkBudget(
    category: 'agent' | 'nlCommand',
    nowMs: number = Date.now(),
  ): Promise<{ allowed: boolean; spentUsd: number; capUsd: number }> {
    const key = formatUtcDateKey(nowMs);
    if (!this.budgetCache || this.budgetCache.key !== key) {
      await this.refreshBudgetCache(nowMs);
    } else if (nowMs - this.budgetCache.fetchedAtMs >= this.budgetCacheTtlMs) {
      void this.refreshBudgetCache(nowMs);
    }
    const doc = this.mergedBudget(nowMs);
    if (category === 'agent') {
      return {
        allowed: doc.agentSpentUsd < doc.agentCapUsd,
        spentUsd: doc.agentSpentUsd,
        capUsd: doc.agentCapUsd,
      };
    }
    return {
      allowed: doc.nlCommandSpentUsd < doc.nlCommandCapUsd,
      spentUsd: doc.nlCommandSpentUsd,
      capUsd: doc.nlCommandCapUsd,
    };
  }

  /**
   * Accumulates usage in memory (no Firestore transaction per call). Buffered deltas are
   * written every `budgetFlushIntervalMs` with `FieldValue.increment`, so concurrent
   * instances never contend on a read-modify-write and never abort.
   */
  async recordUsage(
    category: 'agent' | 'nlCommand',
    tokensIn: number,
    tokensOut: number,
    costUsd?: number,
    nowMs: number = Date.now(),
  ): Promise<BudgetDayDoc> {
    const key = formatUtcDateKey(nowMs);
    const deltaUsd = costUsd ?? estimateGeminiFlashCostUsd(tokensIn, tokensOut);
    let pending = this.pendingUsage.get(key);
    if (!pending) {
      pending = emptyDelta();
      this.pendingUsage.set(key, pending);
    }
    if (category === 'agent') {
      pending.agentSpentUsd += deltaUsd;
      pending.agentTokensIn += Math.max(0, tokensIn);
      pending.agentTokensOut += Math.max(0, tokensOut);
      pending.agentCalls += 1;
    } else {
      pending.nlCommandSpentUsd += deltaUsd;
      pending.nlTokensIn += Math.max(0, tokensIn);
      pending.nlTokensOut += Math.max(0, tokensOut);
      pending.nlCalls += 1;
    }
    this.ensureFlushTimer();
    return this.mergedBudget(nowMs);
  }

  /** Writes all buffered usage with atomic increments; failed deltas are re-queued. */
  async flushUsage(): Promise<void> {
    if (this.flushInFlight) {
      await this.flushInFlight;
    }
    if (this.pendingUsage.size === 0) return;
    const batch = [...this.pendingUsage.entries()];
    this.pendingUsage.clear();
    for (const [key, d] of batch) this.flushingUsage.set(key, d);
    const run = (async () => {
      let flushedAny = false;
      for (const [key, d] of batch) {
        const ref = this.db.collection(this.colName('budget')).doc(key);
        try {
          await ref.set(
            {
              date: key,
              agentCapUsd: AGENT_DAILY_BUDGET_USD,
              nlCommandCapUsd: NL_COMMAND_DAILY_BUDGET_USD,
              agentSpentUsd: FieldValue.increment(Number(d.agentSpentUsd.toFixed(6))),
              agentTokensIn: FieldValue.increment(d.agentTokensIn),
              agentTokensOut: FieldValue.increment(d.agentTokensOut),
              agentCalls: FieldValue.increment(d.agentCalls),
              nlCommandSpentUsd: FieldValue.increment(Number(d.nlCommandSpentUsd.toFixed(6))),
              nlTokensIn: FieldValue.increment(d.nlTokensIn),
              nlTokensOut: FieldValue.increment(d.nlTokensOut),
              nlCalls: FieldValue.increment(d.nlCalls),
              updatedAt: Date.now(),
            },
            { merge: true },
          );
          flushedAny = true;
        } catch (err) {
          this.flushingUsage.delete(key);
          const back = this.pendingUsage.get(key) ?? emptyDelta();
          this.pendingUsage.set(key, sumDelta(back, d));
          console.error(
            `[persistence] budget flush failed for ${key}; re-queued: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (flushedAny) {
        // Re-read the shared doc (which now includes our increments) before dropping the
        // in-flight delta, so `checkBudget` never under-counts in between.
        if (this.budgetRefresh) await this.budgetRefresh;
        await this.refreshBudgetCache(Date.now());
      }
      for (const [key] of batch) this.flushingUsage.delete(key);
    })();
    this.flushInFlight = run;
    try {
      await run;
    } finally {
      this.flushInFlight = null;
    }
  }

  /** Stops the flush timer and writes any remaining buffered usage. */
  async close(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushUsage();
  }

  private ensureFlushTimer(): void {
    if (this.flushTimer || this.budgetFlushIntervalMs <= 0) return;
    this.flushTimer = setInterval(() => {
      void this.flushUsage().catch((err) => {
        console.error(`[persistence] budget flush error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.budgetFlushIntervalMs);
    this.flushTimer.unref?.();
  }

  private refreshBudgetCache(nowMs: number): Promise<void> {
    if (this.budgetRefresh) return this.budgetRefresh;
    const key = formatUtcDateKey(nowMs);
    this.budgetRefresh = (async () => {
      try {
        const snap = await this.db.collection(this.colName('budget')).doc(key).get();
        const data = snap.exists ? (snap.data() as Partial<BudgetDayDoc>) : null;
        this.budgetCache = {
          key,
          doc: { ...emptyBudgetDoc(key, nowMs), ...(data ?? {}) },
          fetchedAtMs: nowMs,
        };
      } catch (err) {
        // Keep the previous value (or an empty doc for a new day) and retry on the next check.
        console.error(
          `[persistence] budget read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!this.budgetCache || this.budgetCache.key !== key) {
          this.budgetCache = { key, doc: emptyBudgetDoc(key, nowMs), fetchedAtMs: 0 };
        }
      } finally {
        this.budgetRefresh = null;
      }
    })();
    return this.budgetRefresh;
  }

  /** Cached shared doc + this instance's unflushed delta, with the code-defined caps. */
  private mergedBudget(nowMs: number): BudgetDayDoc {
    const key = formatUtcDateKey(nowMs);
    const base =
      this.budgetCache && this.budgetCache.key === key
        ? this.budgetCache.doc
        : emptyBudgetDoc(key, nowMs);
    let merged = { ...base };
    const flushing = this.flushingUsage.get(key);
    if (flushing) merged = addDelta(merged, flushing);
    const pending = this.pendingUsage.get(key);
    if (pending) merged = addDelta(merged, pending);
    merged.agentCapUsd = AGENT_DAILY_BUDGET_USD;
    merged.nlCommandCapUsd = NL_COMMAND_DAILY_BUDGET_USD;
    return merged;
  }

  async getBudget(nowMs: number = Date.now()): Promise<BudgetDayDoc> {
    await this.refreshBudgetCache(nowMs);
    return this.mergedBudget(nowMs);
  }

  async setBudgetForTesting(
    overrides: Partial<BudgetDayDoc>,
    nowMs: number = Date.now(),
  ): Promise<void> {
    await this.fallback.setBudgetForTesting(overrides, nowMs);
  }

  async publishTransfer(transfer: Transfer): Promise<string> {
    const topic = this.pubsub.topic(this.transfersTopic);
    const data = Buffer.from(JSON.stringify(transfer), 'utf8');
    return topic.publishMessage({
      data,
      attributes: {
        toSite: transfer.toSite,
        fromSite: transfer.fromSite,
      },
    });
  }

  /**
   * Streaming pull on `TRANSFERS_SUBSCRIPTION` (default `site-transfers-<siteId><suffix>`).
   * A non-retryable stream error (missing subscription, IAM) closes the stream; it is logged
   * once per failure streak and reopened with capped exponential backoff (5 s .. 5 min).
   */
  subscribeTransfers(
    siteId: SiteId,
    onTransfer: (payload: unknown) => boolean,
  ): () => Promise<void> {
    const name = process.env.TRANSFERS_SUBSCRIPTION || `site-transfers-${siteId}${this.suffix}`;
    let stopped = false;
    let current: Subscription | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = TRANSFER_PULL_MIN_BACKOFF_MS;
    let failureStreak = 0;

    const open = (): void => {
      if (stopped) return;
      const sub = this.pubsub.subscription(name, {
        flowControl: { maxMessages: 16, allowExcessMessages: false },
      });
      current = sub;
      sub.on('message', (message: Message) => {
        failureStreak = 0;
        backoffMs = TRANSFER_PULL_MIN_BACKOFF_MS;
        let payload: unknown;
        try {
          payload = JSON.parse(message.data.toString('utf8'));
        } catch {
          console.error(`[persistence] transfer ${message.id} on ${name} is not JSON; acked and dropped`);
          message.ack();
          return;
        }
        let ack = false;
        try {
          ack = onTransfer(payload);
        } catch (err) {
          console.error(
            `[persistence] transfer ${message.id} handler threw; nacked: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (ack) message.ack();
        else message.nack();
      });
      sub.on('error', (err: Error) => {
        failureStreak += 1;
        if (failureStreak === 1) {
          console.error(`[persistence] transfer pull on ${name} failed (retrying with backoff): ${err.message}`);
        }
        sub.removeAllListeners();
        void sub.close().catch(() => undefined);
        if (current === sub) current = null;
        if (stopped) return;
        retryTimer = setTimeout(open, backoffMs);
        retryTimer.unref?.();
        backoffMs = Math.min(TRANSFER_PULL_MAX_BACKOFF_MS, backoffMs * 2);
      });
    };

    open();
    return async () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      const sub = current;
      current = null;
      if (sub) {
        sub.removeAllListeners('message');
        await sub.close();
      }
    };
  }
}

const TRANSFER_PULL_MIN_BACKOFF_MS = 5_000;
const TRANSFER_PULL_MAX_BACKOFF_MS = 5 * 60_000;

function sumDelta(a: UsageDelta, b: UsageDelta): UsageDelta {
  return {
    agentSpentUsd: a.agentSpentUsd + b.agentSpentUsd,
    agentTokensIn: a.agentTokensIn + b.agentTokensIn,
    agentTokensOut: a.agentTokensOut + b.agentTokensOut,
    agentCalls: a.agentCalls + b.agentCalls,
    nlCommandSpentUsd: a.nlCommandSpentUsd + b.nlCommandSpentUsd,
    nlTokensIn: a.nlTokensIn + b.nlTokensIn,
    nlTokensOut: a.nlTokensOut + b.nlTokensOut,
    nlCalls: a.nlCalls + b.nlCalls,
  };
}

function addDelta(doc: BudgetDayDoc, d: UsageDelta): BudgetDayDoc {
  return {
    ...doc,
    agentSpentUsd: Number(((doc.agentSpentUsd ?? 0) + d.agentSpentUsd).toFixed(6)),
    agentTokensIn: (doc.agentTokensIn ?? 0) + d.agentTokensIn,
    agentTokensOut: (doc.agentTokensOut ?? 0) + d.agentTokensOut,
    agentCalls: (doc.agentCalls ?? 0) + d.agentCalls,
    nlCommandSpentUsd: Number(((doc.nlCommandSpentUsd ?? 0) + d.nlCommandSpentUsd).toFixed(6)),
    nlTokensIn: (doc.nlTokensIn ?? 0) + d.nlTokensIn,
    nlTokensOut: (doc.nlTokensOut ?? 0) + d.nlTokensOut,
    nlCalls: (doc.nlCalls ?? 0) + d.nlCalls,
  };
}
