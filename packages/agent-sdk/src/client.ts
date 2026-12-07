import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  ActiveCrisisSchema,
  AgentDirectiveSchema,
  AgentLeaderboardResponseSchema,
  AgentRegisterResponseSchema,
  BayWindowSchema,
  CARGO_TRAITS,
  CommanderOrderMessageSchema,
  CommanderSquadStateSchema,
  CoopMutatorIdSchema,
  CoopWaveStateSchema,
  ForkliftClassSchema,
  HeatRoomCodeSchema,
  HeatRoomStateSchema,
  JoinResponseSchema,
  ManagerMessageSchema,
  ServerMessageSchema,
  StartCommanderRunMessageSchema,
  dequantiseCoord,
  type ActiveCrisis,
  type AgentDirective,
  type AgentJoinRequest,
  type AgentLeaderboardResponse,
  type AgentRegisterRequest,
  type AgentRegisterResponse,
  type BayWindow,
  type CargoTrait,
  type CommandEchoMessage,
  type CommanderSquadState,
  type CommanderTruckSpec,
  type CoopMutatorId,
  type CoopWaveState,
  type DispatchParams,
  type EvictionReason,
  type FloorOrdersStatus,
  type ForkliftClass,
  type HeatRoomState,
  type JoinRequest,
  type JoinResponse,
  type ManagerOp,
  type Phase,
  type RunMode,
  type ServerMessage,
  type SiteId,
  type VehicleTactics,
} from '@warehouse/protocol';

const CARGO_TRAIT_SET = new Set<string>(CARGO_TRAITS);

export interface VehicleObservation {
  id: string;
  x: number;
  y: number;
  angle: number;
  speedNow: number;
  battery: number;
  humanCharging?: boolean;
  cargoCount: number;
  inRange: boolean;
  shipped: number;
  points: number;
  runMode?: RunMode;
  runStartedAt?: number | null;
  runEndsAt?: number | null;
  runPts?: number;
  runDeliveries?: number;
  runFinished?: boolean;
  stunnedUntil?: number;
  streak?: number;
  bestStreak?: number;
  combo?: number;
  comboBest?: number;
  runTimeLeft?: number;
  onTimePct?: number | null;
  ppm?: number;
  chassis?: ForkliftClass;
  sway?: number;
  swayWarn?: number;
  nearMissStreak?: number;
  buzzerGraceUntil?: number | null;
  honkAt?: number;
  heatRoomCode?: string | null;
  commanderId?: string | null;
  isCommanderSquad?: boolean;
  /** Order IDs currently offered in a fareOffer choice (only these may be passed to `chooseOrder`). */
  fareOfferOrderIds?: number[];
  guide?: {
    kind?: string;
    x?: number;
    y?: number;
    inRange?: boolean;
    stow?: boolean;
    text?: string;
  };
}

export interface OrderObservation {
  id: string | number;
  pickupX: number;
  pickupY: number;
  dropX: number;
  dropY: number;
  value: number;
  p0: boolean;
  sku?: string;
  due?: number;
  zone?: string;
  bay?: string;
  putawayX?: number;
  putawayY?: number;
  xdockBay?: string;
  xdockDue?: number;
  trait?: CargoTrait;
  freshness?: number;
  claimant?: string | null;
}

export interface NearbyVehicleObservation {
  id: string;
  x: number;
  y: number;
  angle?: number;
  speedNow?: number;
  state?: string;
  battery?: number;
  cargoCount?: number;
  strategy?: string;
  chassis?: ForkliftClass;
  driver?: string | null;
  human?: boolean;
  points?: number;
  shipped?: number;
  deliveries?: number;
  incidents?: number;
  msg?: string;
  tactics?: VehicleTactics;
  directive?: AgentDirective | null;
  commanderId?: string | null;
  isCommanderSquad?: boolean;
  heatRoomCode?: string | null;
  sway?: number;
  swayWarn?: number;
}

export interface HazardObservation {
  id?: string | number;
  x: number;
  y: number;
  until?: number;
}

export interface ChargerObservation {
  x: number;
  y: number;
}

export interface CardObservation {
  id: string;
  type?: string;
  title?: string;
  desc?: string;
  pts?: number;
  goal?: number;
  progress?: number;
  status?: string;
}

export interface RunEvictedSummary {
  vid: string | number;
  reason: EvictionReason;
  pts: number;
  shipped: number;
  incidents: number;
  bestStreak: number;
  runMode: RunMode;
}

export interface FloorObservation {
  siteId: SiteId;
  tick: number;
  phase: Phase;
  tier: number;
  self: VehicleObservation | null;
  /** Other vehicles on the floor (for collision avoidance and traffic awareness). */
  otherVehicles: NearbyVehicleObservation[];
  orders: OrderObservation[];
  /** Active spills/hazards on the floor. */
  hazards: HazardObservation[];
  /** Charging station tile coordinates for the current warehouse tier. */
  chargers: ChargerObservation[];
  /** Card IDs currently offered to keep via `keepCards(...)`. */
  dealtCards: string[];
  /** Full metadata for currently offered cards. */
  offerCards: CardObservation[];
  /** Currently active kept contract cards. */
  activeCards: CardObservation[];
  /** Populated once the server emits `runEvicted` (e.g. `run_complete` at Blitz end). */
  evicted: RunEvictedSummary | null;
  /** Active floor-wide crisis event (null when calm). */
  activeCrisis?: ActiveCrisis | null;
  /** Timed dock bay windows keyed by bay id (null when none). */
  bayWindows?: Record<string, BayWindow> | null;
  /** Active Co-Op Shift Quota Wave state (null when inactive). */
  coopWave?: CoopWaveState | null;
  /** Active Synced Blitz Heat room state for this driver (null when not in a heat). */
  heatRoom?: HeatRoomState | null;
  /** Active Shift Commander squad state for this player (null when inactive). */
  commanderSquad?: CommanderSquadState | null;
  /** Per-recipient Floor-order cooldown and ownership status. */
  floorOrders?: FloorOrdersStatus | null;
  stats: {
    shipped: number;
    backlog: number;
  };
}

/** Alias for `FloorObservation` including full Wave 2 mode & crisis state. */
export type WorldObservation = FloorObservation;

export interface FloorActionParams {
  x?: number;
  y?: number;
  dispatch?: DispatchParams;
}

export interface InputCommand {
  up?: boolean;
  down?: boolean;
  left?: boolean;
  right?: boolean;
  boost?: boolean;
  moveAngle?: number;
}

export interface AgentClientOptions {
  /** Public lobby origin, e.g. `https://freightfloor.com` or `http://127.0.0.1:8080`. */
  lobbyUrl: string;
  /**
   * Personal bearer key (`ffa_...`) minted via `registerAgent()`.
   * When provided, connects via `POST /api/agents/join` (BYO Agent League).
   * When omitted, connects via standard lobby guest join (`POST /api/join`, enabling Shift Commander, Co-Op Waves, Blitz Heats, and local testing).
   */
  apiKey?: string;
  /** Optional guest client ID for `POST /api/join` (random UUID generated when omitted). */
  clientId?: string;
  /** Optional driver callsign for guest `POST /api/join`. */
  name?: string;
  /** Optional Synced Blitz Heat room code for guest `POST /api/join`. */
  roomCode?: string;
  /** Optional spectator-only flag for guest `POST /api/join`. */
  spectateOnly?: boolean;
  /** Optional preferred site shard. */
  prefer?: SiteId;
  /** Optional run mode (`blitz`, `freerange`, `daily`, `coop`, `heat`, `commander`). */
  mode?: RunMode;
  /** Optional self-declared model/runtime label (e.g. `gemini-3.5-flash`, `rust-astar`). */
  model?: string;
  /** Override WS URL (useful in local tests). */
  wsUrlOverride?: string;
  /** Connect timeout in ms (default 10_000). */
  connectTimeoutMs?: number;
  /** Optional hook for every validated server message. */
  onMessage?: (msg: ServerMessage) => void;
  /** Optional hook for server error frames (`type: 'error'`). */
  onErrorFrame?: (err: { code: string; message: string }) => void;
  /** Optional hook for server commandEcho frames (`type: 'commandEcho'`). */
  onCommandEcho?: (echo: CommandEchoMessage) => void;
  /** Optional hook when the current run ends / is evicted (`type: 'runEvicted'`). */
  onRunEvicted?: (evicted: RunEvictedSummary) => void;
  /** Optional hook when socket closes. */
  onClose?: (code: number, reason: string) => void;
}

const BAY_COORDS: Record<string, { x: number; y: number }> = {
  E1: { x: 58, y: 6 },
  E2: { x: 58, y: 9 },
  E3: { x: 58, y: 15 },
  E4: { x: 58, y: 18 },
  E5: { x: 58, y: 24 },
  E6: { x: 58, y: 27 },
  E7: { x: 58, y: 33 },
  E8: { x: 58, y: 36 },
  E9: { x: 58, y: 47 },
  E10: { x: 58, y: 50 },
  E11: { x: 58, y: 56 },
  E12: { x: 58, y: 59 },
  E13: { x: 58, y: 65 },
  E14: { x: 58, y: 68 },
  E15: { x: 58, y: 74 },
  E16: { x: 58, y: 77 },
  E17: { x: 58, y: 83 },
  E18: { x: 58, y: 86 },
  E19: { x: 58, y: 92 },
  E20: { x: 58, y: 95 },
};

function retBayCoords(siteId?: SiteId): { x: number; y: number } {
  const base = siteId ? siteId.split('-')[0] : 'den';
  return { x: base === 'slc' || base === 'phx' ? 17 : 11, y: 32 };
}

function chargersForTier(tier: number): ChargerObservation[] {
  const out: ChargerObservation[] = [];
  for (let i = 0; i < 10; i++) out.push({ x: 8 + i, y: 40 });
  for (let i = 0; i < 10; i++) out.push({ x: 22 + i, y: 40 });
  const clamped = Math.max(0, Math.min(6, Math.floor(tier)));
  for (let j = 1; j <= clamped; j++) {
    const y0 = 46 + 9 * (j - 1);
    for (let i = 0; i < 8; i++) out.push({ x: 8 + i, y: y0 - 1 });
  }
  return out;
}

export function extractOrdersFromWire(
  rawOrders: unknown,
  baysById?: ReadonlyMap<string, { x: number; y: number }>,
  siteId?: SiteId,
): OrderObservation[] {
  if (!Array.isArray(rawOrders)) return [];
  const out: OrderObservation[] = [];
  for (const item of rawOrders) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.state === 'string' && o.state !== 'open') continue;
    const id = (o.id ?? o.orderId) as string | number | undefined;
    if (id === undefined) continue;
    const slot = o.slot as { ax?: number; ay?: number; rx?: number; ry?: number; zone?: string } | undefined;
    const putaway = o.putaway as { ax?: number; ay?: number; rx?: number; ry?: number } | undefined;
    const pickup = o.pickup as { x?: number; y?: number } | undefined;
    const drop = o.drop as { x?: number; y?: number } | undefined;
    const pickupX =
      typeof slot?.ax === 'number'
        ? slot.ax
        : typeof slot?.rx === 'number'
          ? slot.rx
          : typeof o.px === 'number'
            ? o.px
            : typeof o.pickupX === 'number'
              ? o.pickupX
              : typeof pickup?.x === 'number'
                ? pickup.x
                : 10;
    const pickupY =
      typeof slot?.ay === 'number'
        ? slot.ay
        : typeof slot?.ry === 'number'
          ? slot.ry
          : typeof o.py === 'number'
            ? o.py
            : typeof o.pickupY === 'number'
              ? o.pickupY
              : typeof pickup?.y === 'number'
                ? pickup.y
                : 20;
    const putawayX =
      typeof putaway?.ax === 'number'
        ? putaway.ax
        : typeof putaway?.rx === 'number'
          ? putaway.rx
          : undefined;
    const putawayY =
      typeof putaway?.ay === 'number'
        ? putaway.ay
        : typeof putaway?.ry === 'number'
          ? putaway.ry
          : undefined;
    const bayId = typeof o.bay === 'string' ? o.bay : undefined;
    const bayCoords =
      bayId === 'RET'
        ? baysById?.get('RET') ?? retBayCoords(siteId)
        : bayId
          ? baysById?.get(bayId) ?? BAY_COORDS[bayId]
          : undefined;
    const dropX =
      typeof o.dx === 'number'
        ? o.dx
        : typeof o.dropX === 'number'
          ? o.dropX
          : typeof drop?.x === 'number'
            ? drop.x
            : bayCoords?.x ?? putawayX ?? 58;
    const dropY =
      typeof o.dy === 'number'
        ? o.dy
        : typeof o.dropY === 'number'
          ? o.dropY
          : typeof drop?.y === 'number'
            ? drop.y
            : bayCoords?.y ?? putawayY ?? 24;
    const value = typeof o.value === 'number' ? o.value : 50;
    const p0 = o.priority === 'P0' || o.p0 === true;
    const sku = typeof o.sku === 'string' ? o.sku : undefined;
    const due = typeof o.due === 'number' ? o.due : undefined;
    const xdockBay = typeof o.xdockBay === 'string' ? o.xdockBay : undefined;
    const xdockDue = typeof o.xdockDue === 'number' ? o.xdockDue : undefined;
    const trait =
      typeof o.trait === 'string' && CARGO_TRAIT_SET.has(o.trait)
        ? (o.trait as CargoTrait)
        : undefined;
    const freshness =
      typeof o.freshness === 'number' && Number.isFinite(o.freshness)
        ? o.freshness
        : undefined;
    const claimant =
      typeof o.claimant === 'string' || o.claimant === null
        ? (o.claimant as string | null)
        : undefined;
    out.push({
      id,
      pickupX,
      pickupY,
      dropX,
      dropY,
      value,
      p0,
      ...(sku ? { sku } : {}),
      ...(due !== undefined ? { due } : {}),
      ...(typeof slot?.zone === 'string' ? { zone: slot.zone } : {}),
      ...(bayId ? { bay: bayId } : {}),
      ...(putawayX !== undefined ? { putawayX } : {}),
      ...(putawayY !== undefined ? { putawayY } : {}),
      ...(xdockBay ? { xdockBay } : {}),
      ...(xdockDue !== undefined ? { xdockDue } : {}),
      ...(trait ? { trait } : {}),
      ...(freshness !== undefined ? { freshness } : {}),
      ...(claimant !== undefined ? { claimant } : {}),
    });
  }
  return out;
}

/** Register a new BYO external forklift agent and mint a one-time bearer API key (`ffa_...`). */
export async function registerAgent(
  lobbyUrl: string,
  req: AgentRegisterRequest,
): Promise<AgentRegisterResponse> {
  const base = lobbyUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/api/agents/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST /api/agents/register failed (${res.status}): ${text}`);
  }
  return AgentRegisterResponseSchema.parse(await res.json());
}

/** Request a short-lived signed WebSocket driver ticket for a registered external agent. */
export async function joinAgent(
  lobbyUrl: string,
  apiKey: string,
  req: AgentJoinRequest = {},
): Promise<JoinResponse> {
  const base = lobbyUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/api/agents/join`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST /api/agents/join failed (${res.status}): ${text}`);
  }
  return JoinResponseSchema.parse(await res.json());
}

/** Request a short-lived signed WebSocket ticket via standard lobby guest join (`POST /api/join`). */
export async function joinGuest(
  lobbyUrl: string,
  req: Omit<JoinRequest, 'clientId'> & { clientId?: string } = {},
): Promise<JoinResponse> {
  const base = lobbyUrl.replace(/\/$/, '');
  const body: JoinRequest = {
    ...req,
    clientId: req.clientId && req.clientId.trim() ? req.clientId.trim() : `ff-mcp-${randomUUID()}`,
  };
  const res = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'FreightFloor-AgentSDK/0.1.0',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST /api/join failed (${res.status}): ${text}`);
  }
  return JoinResponseSchema.parse(await res.json());
}

/** Fetch the public Agent League leaderboard (BYO external agents only). */
export async function getAgentLeaderboard(lobbyUrl: string): Promise<AgentLeaderboardResponse> {
  const base = lobbyUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/api/agents/leaderboard`);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GET /api/agents/leaderboard failed (${res.status}): ${text}`);
  }
  return AgentLeaderboardResponseSchema.parse(await res.json());
}

/**
 * Typed WebSocket client for driving a Freight Floor forklift as a BYO external agent.
 * Handles `/api/agents/join`, `hello` handshake, quantized delta decoding, and clean actions.
 */
export class FreightFloorAgentClient {
  private ws: WebSocket | null = null;
  private seq = 0;
  private joinInfo: JoinResponse | null = null;
  private publicId: string | null = null;
  private vehicleId: string | null = null;
  private self: VehicleObservation | null = null;
  private otherVehicles = new Map<string, NearbyVehicleObservation>();
  private orders: OrderObservation[] = [];
  private hazards: HazardObservation[] = [];
  private chargers: ChargerObservation[] = chargersForTier(0);
  private baysById = new Map<string, { x: number; y: number }>();
  private dealtCards: string[] = [];
  private offerCards: CardObservation[] = [];
  private activeCards: CardObservation[] = [];
  private evicted: RunEvictedSummary | null = null;
  private activeCrisis: ActiveCrisis | null = null;
  private bayWindows: Record<string, BayWindow> | null = null;
  private coopWave: CoopWaveState | null = null;
  private heatRoom: HeatRoomState | null = null;
  private commanderSquad: CommanderSquadState | null = null;
  private floorOrders: FloorOrdersStatus | null = null;
  private phase: Phase = 'running';
  private tier = 0;
  private tick = 0;
  private shipped = 0;
  private backlog = 0;

  constructor(private readonly opts: AgentClientOptions) {}

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get session(): JoinResponse | null {
    return this.joinInfo;
  }

  get currentPublicId(): string | null {
    return this.publicId;
  }

  get currentVehicleId(): string | null {
    return this.vehicleId;
  }

  observe(): WorldObservation | null {
    return this.getObservation();
  }

  getObservation(): FloorObservation | null {
    if (!this.joinInfo) return null;
    return {
      siteId: this.joinInfo.siteId,
      tick: this.tick,
      phase: this.phase,
      tier: this.tier,
      self: this.self ? { ...this.self, guide: this.self.guide ? { ...this.self.guide } : undefined } : null,
      otherVehicles: Array.from(this.otherVehicles.values()).map((v) => ({
        ...v,
        ...(v.tactics ? { tactics: { ...v.tactics } } : {}),
        ...(v.directive ? { directive: { ...v.directive } } : {}),
      })),
      orders: this.orders.map((o) => ({ ...o })),
      hazards: this.hazards.map((h) => ({ ...h })),
      chargers: this.chargers.map((c) => ({ ...c })),
      dealtCards: [...this.dealtCards],
      offerCards: this.offerCards.map((c) => ({ ...c })),
      activeCards: this.activeCards.map((c) => ({ ...c })),
      evicted: this.evicted ? { ...this.evicted } : null,
      activeCrisis: this.activeCrisis ? { ...this.activeCrisis, targetBays: [...this.activeCrisis.targetBays] } : null,
      bayWindows: this.bayWindows ? { ...this.bayWindows } : null,
      coopWave: this.coopWave
        ? {
            ...this.coopWave,
            activeMutators: [...this.coopWave.activeMutators],
            voteOptions: [...this.coopWave.voteOptions],
            voteCounts: { ...this.coopWave.voteCounts },
          }
        : null,
      heatRoom: this.heatRoom
        ? {
            ...this.heatRoom,
            players: this.heatRoom.players.map((p) => ({ ...p })),
          }
        : null,
      commanderSquad: this.commanderSquad
        ? {
            ...this.commanderSquad,
            squadVids: [...this.commanderSquad.squadVids],
          }
        : null,
      floorOrders: this.floorOrders
        ? {
            rush: { ...this.floorOrders.rush },
            p0: { ...this.floorOrders.p0 },
            cones: { mine: [...this.floorOrders.cones.mine] },
            dispatch: { ...this.floorOrders.dispatch },
            fleet: { ...this.floorOrders.fleet },
            nl: { ...this.floorOrders.nl },
          }
        : null,
      stats: {
        shipped: this.shipped,
        backlog: this.backlog,
      },
    };
  }

  async connect(): Promise<JoinResponse> {
    const joined =
      this.opts.apiKey && this.opts.apiKey.trim().length > 0
        ? await joinAgent(this.opts.lobbyUrl, this.opts.apiKey.trim(), {
            ...(this.opts.prefer ? { prefer: this.opts.prefer } : {}),
            ...(this.opts.mode ? { mode: this.opts.mode } : {}),
            ...(this.opts.model ? { model: this.opts.model } : {}),
          })
        : await joinGuest(this.opts.lobbyUrl, {
            ...(this.opts.clientId ? { clientId: this.opts.clientId } : {}),
            ...(this.opts.name ? { name: this.opts.name } : {}),
            ...(this.opts.prefer ? { prefer: this.opts.prefer } : {}),
            ...(this.opts.mode ? { mode: this.opts.mode } : {}),
            ...(this.opts.roomCode ? { roomCode: this.opts.roomCode } : {}),
            ...(this.opts.spectateOnly !== undefined ? { spectateOnly: this.opts.spectateOnly } : {}),
          });
    this.joinInfo = joined;
    const wsUrl = this.opts.wsUrlOverride ?? joined.wsUrl;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let welcomed = false;
      const timeout = setTimeout(() => {
        if (!welcomed) {
          ws.close();
          reject(new Error('Timed out waiting for welcome message from Freight Floor site'));
        }
      }, this.opts.connectTimeoutMs ?? 10_000);

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', ticket: joined.ticket }));
      });

      ws.on('message', (raw) => {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const parsed = ServerMessageSchema.safeParse(parsedJson);
        if (!parsed.success) return;
        const msg = parsed.data;

        if (msg.type === 'welcome') {
          this.publicId = msg.you.clientId ?? this.joinInfo?.publicId ?? null;
          this.vehicleId = msg.you.vid ?? null;
          this.evicted = null;
          if (msg.floorOrders) {
            this.floorOrders = msg.floorOrders;
          }
          if (msg.snapshot) {
            this.ingestSnapshot(msg.snapshot);
          }
          this.opts.onMessage?.(msg);
          if (!welcomed) {
            welcomed = true;
            clearTimeout(timeout);
            resolve();
          }
          return;
        }

        if (msg.type === 'error') {
          this.opts.onMessage?.(msg);
          this.opts.onErrorFrame?.({ code: msg.code, message: msg.message });
          if (!welcomed) {
            clearTimeout(timeout);
            reject(new Error(`Site rejected connection (${msg.code}): ${msg.message}`));
          }
          return;
        }

        if (msg.type === 'commandEcho') {
          this.opts.onMessage?.(msg);
          this.opts.onCommandEcho?.(msg);
          return;
        }

        if (msg.type === 'delta') {
          this.ingestDelta(msg);
        } else if (msg.type === 'phase') {
          this.phase = msg.phase;
        } else if (msg.type === 'runEvicted') {
          const summary: RunEvictedSummary = {
            vid: msg.vid,
            reason: msg.reason,
            pts: msg.pts,
            shipped: msg.shipped,
            incidents: msg.incidents,
            bestStreak: msg.bestStreak,
            runMode: msg.runMode,
          };
          this.evicted = summary;
          if (this.self) {
            this.self = {
              ...this.self,
              runFinished: true,
              points: Math.max(this.self.points, msg.pts),
              shipped: Math.max(this.self.shipped, msg.shipped),
            };
          }
          this.opts.onRunEvicted?.(summary);
        } else if (msg.type === 'ack' && this.self) {
          if (typeof msg.x === 'number') this.self.x = msg.x;
          if (typeof msg.y === 'number') this.self.y = msg.y;
          if (typeof msg.angle === 'number') this.self.angle = msg.angle;
          if (typeof msg.speedNow === 'number') this.self.speedNow = msg.speedNow;
          if (typeof msg.sway === 'number') this.self.sway = msg.sway;
        }
        this.opts.onMessage?.(msg);
      });

      ws.on('error', (err) => {
        if (!welcomed) {
          clearTimeout(timeout);
          reject(err);
        }
      });

      ws.on('close', (code, reasonBuf) => {
        this.ws = null;
        this.opts.onClose?.(code, reasonBuf.toString());
      });
    });

    return joined;
  }

  sendRaw(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  sendInput(cmd: InputCommand): void {
    this.seq += 1;
    this.sendRaw({
      type: 'input',
      seq: this.seq,
      up: Boolean(cmd.up),
      down: Boolean(cmd.down),
      left: Boolean(cmd.left),
      right: Boolean(cmd.right),
      boost: Boolean(cmd.boost),
      ...(typeof cmd.moveAngle === 'number' ? { moveAngle: cmd.moveAngle } : {}),
    });
  }

  interact(): void {
    this.sendRaw({ type: 'interact' });
  }

  chooseOrder(orderId: number): void {
    this.sendRaw({ type: 'chooseOrder', orderId });
  }

  setChassis(chassis: ForkliftClass): void {
    const validated = ForkliftClassSchema.parse(chassis);
    this.sendRaw({ type: 'setChassis', chassis: validated });
  }

  honk(): void {
    this.sendRaw({ type: 'honk' });
  }

  startCoopWave(): void {
    this.sendRaw({ type: 'startCoopWave' });
  }

  voteCoopPerk(mutator: CoopMutatorId): void {
    const validated = CoopMutatorIdSchema.parse(mutator);
    this.sendRaw({ type: 'voteCoopPerk', mutator: validated });
  }

  joinHeatRoom(roomCode: string): void {
    const validated = HeatRoomCodeSchema.parse(roomCode.trim().toUpperCase());
    this.sendRaw({ type: 'joinHeatRoom', roomCode: validated });
  }

  leaveHeatRoom(): void {
    this.sendRaw({ type: 'leaveHeatRoom' });
  }

  startHeatRoom(roomCode: string): void {
    const validated = HeatRoomCodeSchema.parse(roomCode.trim().toUpperCase());
    this.sendRaw({ type: 'startHeatRoom', roomCode: validated });
  }

  startCommanderRun(trucks: CommanderTruckSpec[]): void {
    const msg = StartCommanderRunMessageSchema.parse({ type: 'startCommanderRun', trucks });
    this.sendRaw(msg);
  }

  commanderOrder(vid: string, directive: AgentDirective): void {
    const validatedDirective = AgentDirectiveSchema.parse(directive);
    const msg = CommanderOrderMessageSchema.parse({
      type: 'commanderOrder',
      vid,
      directive: validatedDirective,
    });
    this.sendRaw(msg);
  }

  floorAction(op: ManagerOp, params?: FloorActionParams): void {
    const msg = ManagerMessageSchema.parse({
      type: 'manager',
      op,
      ...(params?.x !== undefined ? { x: params.x } : {}),
      ...(params?.y !== undefined ? { y: params.y } : {}),
      ...(params?.dispatch !== undefined ? { dispatch: params.dispatch } : {}),
    });
    this.sendRaw(msg);
  }

  setRunMode(mode: RunMode): void {
    this.sendRaw({ type: 'setRunMode', mode });
  }

  keepCards(ids: string[]): void {
    this.sendRaw({ type: 'keepCards', ids });
    if (ids.length > 0) {
      // Optimistically clear pending offer so a second decide() tick before the next
      // full delta does not double-send keepCards and trigger `keep_cards_failed`.
      this.dealtCards = [];
      this.offerCards = [];
    }
  }

  close(): void {
    if (this.ws) {
      try {
        this.ws.close(1000, 'Agent shutdown');
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private ingestBays(rawBays: unknown): void {
    if (!Array.isArray(rawBays)) return;
    for (const item of rawBays) {
      if (!item || typeof item !== 'object') continue;
      const b = item as Record<string, unknown>;
      const id = typeof b.id === 'string' ? b.id : typeof b.name === 'string' ? b.name : null;
      const x =
        typeof b.ax === 'number'
          ? b.ax
          : typeof b.dropX === 'number'
            ? b.dropX
            : typeof b.x === 'number'
              ? b.x
              : null;
      const y = typeof b.ay === 'number' ? b.ay : typeof b.y === 'number' ? b.y : null;
      if (id && x !== null && y !== null) {
        this.baysById.set(id, { x, y });
      }
    }
  }

  private ingestHazards(rawHazards: unknown): void {
    if (!Array.isArray(rawHazards)) return;
    const out: HazardObservation[] = [];
    for (const item of rawHazards) {
      if (!item || typeof item !== 'object') continue;
      const h = item as Record<string, unknown>;
      if (typeof h.x !== 'number' || typeof h.y !== 'number') continue;
      out.push({
        ...(typeof h.id === 'string' || typeof h.id === 'number' ? { id: h.id } : {}),
        x: h.x,
        y: h.y,
        ...(typeof h.until === 'number' ? { until: h.until } : {}),
      });
    }
    this.hazards = out;
  }

  private toCardObservation(raw: unknown): CardObservation | null {
    if (!raw || typeof raw !== 'object') return null;
    const c = raw as Record<string, unknown>;
    if (typeof c.id !== 'string') return null;
    return {
      id: c.id,
      ...(typeof c.type === 'string' ? { type: c.type } : {}),
      ...(typeof c.title === 'string' ? { title: c.title } : {}),
      ...(typeof c.desc === 'string' ? { desc: c.desc } : {}),
      ...(typeof c.pts === 'number' ? { pts: c.pts } : {}),
      ...(typeof c.goal === 'number' ? { goal: c.goal } : {}),
      ...(typeof c.progress === 'number' ? { progress: c.progress } : {}),
      ...(typeof c.status === 'string' ? { status: c.status } : {}),
    };
  }

  private ingestHands(rawHands: unknown): void {
    if (!rawHands || typeof rawHands !== 'object') return;
    const handsMap = rawHands as Record<string, unknown>;
    const preferredKeys = [this.publicId, this.joinInfo?.publicId, this.joinInfo?.clientId].filter(
      (k): k is string => Boolean(k),
    );
    let rawHand: unknown;
    for (const key of preferredKeys) {
      if (key in handsMap) {
        rawHand = handsMap[key];
        break;
      }
    }
    if (!rawHand) {
      const entries = Object.values(handsMap).filter(
        (h) => h && typeof h === 'object' && !(h as Record<string, unknown>).ai,
      );
      if (entries.length === 1) {
        rawHand = entries[0];
      }
    }
    if (!rawHand || typeof rawHand !== 'object') {
      // Empty hands map `{}` means no pending offer for this player.
      if (Object.keys(handsMap).length === 0) {
        this.dealtCards = [];
        this.offerCards = [];
      }
      return;
    }
    const hand = rawHand as { offer?: unknown; cards?: unknown };
    const rawOfferList = Array.isArray(hand.offer) ? hand.offer : [];
    const rawCardsList = Array.isArray(hand.cards) ? hand.cards : [];

    // Sim stores dealt cards awaiting keepCards() under `hand.offer` (`Card[] | null`).
    // Also fall back to `status === 'offer'` inside `hand.cards` for compatibility.
    const offerParsed = (
      rawOfferList.length > 0
        ? rawOfferList
        : rawCardsList.filter(
            (c) => c && typeof c === 'object' && (c as Record<string, unknown>).status === 'offer',
          )
    )
      .map((c) => this.toCardObservation(c))
      .filter((c): c is CardObservation => c !== null);

    const activeParsed = rawCardsList
      .map((c) => this.toCardObservation(c))
      .filter((c): c is CardObservation => c !== null && c.status !== 'offer');

    this.offerCards = offerParsed;
    this.dealtCards = offerParsed.map((c) => c.id);
    this.activeCards = activeParsed;
  }

  private ingestSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const snap = snapshot as Record<string, unknown>;
    if (typeof snap.t === 'number') {
      this.tick = snap.t;
    }
    if (typeof snap.phase === 'string') {
      this.phase = snap.phase as Phase;
    }
    if (typeof snap.tier === 'number' && snap.tier !== this.tier) {
      this.tier = snap.tier;
      this.chargers = chargersForTier(snap.tier);
    }
    const totals = snap.totals as { shipped?: unknown } | undefined;
    if (typeof totals?.shipped === 'number') {
      this.shipped = totals.shipped;
    }
    this.ingestBays(snap.bays);
    this.ingestHazards(snap.spills ?? snap.hazards);
    this.orders = extractOrdersFromWire(snap.orders, this.baysById, this.joinInfo?.siteId);
    this.backlog = this.orders.length;
    if (snap.cards || snap.hands) {
      this.ingestHands(snap.cards ?? snap.hands);
    }
    if ('activeCrisis' in snap) {
      const parsedCrisis = ActiveCrisisSchema.nullable().safeParse(snap.activeCrisis);
      if (parsedCrisis.success) this.activeCrisis = parsedCrisis.data;
    }
    if ('bayWindows' in snap) {
      const parsedWin = BayWindowSchema.optional();
      if (snap.bayWindows === null) {
        this.bayWindows = null;
      } else if (snap.bayWindows && typeof snap.bayWindows === 'object') {
        const clean: Record<string, BayWindow> = {};
        for (const [k, val] of Object.entries(snap.bayWindows as Record<string, unknown>)) {
          const ok = parsedWin.safeParse(val);
          if (ok.success && ok.data) clean[k] = ok.data;
        }
        this.bayWindows = clean;
      }
    }
    if ('coopWave' in snap) {
      const parsedCoop = CoopWaveStateSchema.nullable().safeParse(snap.coopWave);
      if (parsedCoop.success) this.coopWave = parsedCoop.data;
    }
    if ('heatRoom' in snap) {
      const parsedHeat = HeatRoomStateSchema.nullable().safeParse(snap.heatRoom);
      if (parsedHeat.success) this.heatRoom = parsedHeat.data;
    }
    if ('commanderSquad' in snap) {
      const parsedCmd = CommanderSquadStateSchema.nullable().safeParse(snap.commanderSquad);
      if (parsedCmd.success) this.commanderSquad = parsedCmd.data;
    }
    if (Array.isArray(snap.vehicles)) {
      this.otherVehicles.clear();
      for (const raw of snap.vehicles) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id : null;
        if (!id) continue;
        if (id === this.vehicleId) {
          this.updateSelfFromRecord(rec);
        } else {
          this.updateOtherVehicleFromRecord(id, rec);
        }
      }
    }
  }

  private ingestDelta(delta: Extract<ServerMessage, { type: 'delta' }>): void {
    this.tick = delta.t;
    if (typeof delta.tier === 'number' && delta.tier !== this.tier) {
      this.tier = delta.tier;
      this.chargers = chargersForTier(delta.tier);
    }
    if (delta.stats) {
      const statsObj = delta.stats as Record<string, unknown>;
      const totals = statsObj.totals as { shipped?: unknown } | undefined;
      if (typeof totals?.shipped === 'number') {
        this.shipped = totals.shipped;
      } else if (typeof statsObj.shipped === 'number') {
        this.shipped = statsObj.shipped;
      }
      if (typeof statsObj.backlog === 'number') {
        this.backlog = statsObj.backlog;
      }
    }
    if (delta.bays) {
      this.ingestBays(delta.bays);
    }
    if (delta.hazards) {
      this.ingestHazards(delta.hazards);
    }
    if (delta.orders) {
      this.orders = extractOrdersFromWire(delta.orders, this.baysById, this.joinInfo?.siteId);
      this.backlog = this.orders.length;
    }
    if (delta.activeCrisis !== undefined) {
      this.activeCrisis = delta.activeCrisis;
    }
    if (delta.bayWindows !== undefined) {
      this.bayWindows = delta.bayWindows;
    }
    if (delta.coopWave !== undefined) {
      this.coopWave = delta.coopWave;
    }
    if (delta.heatRoom !== undefined) {
      this.heatRoom = delta.heatRoom;
    }
    if (delta.commanderSquad !== undefined) {
      this.commanderSquad = delta.commanderSquad;
    }
    if (delta.floorOrders !== undefined) {
      this.floorOrders = delta.floorOrders;
    }
    const seenOther = new Set<string>();
    let seenSelf = false;
    for (const raw of delta.vehicles) {
      const rec = raw as Record<string, unknown>;
      if (raw.id === this.vehicleId) {
        seenSelf = true;
        this.updateSelfFromRecord(rec);
      } else {
        seenOther.add(raw.id);
        this.updateOtherVehicleFromRecord(raw.id, rec);
      }
    }
    for (const id of this.otherVehicles.keys()) {
      if (!seenOther.has(id)) this.otherVehicles.delete(id);
    }
    if (!seenSelf && this.commanderSquad?.active) {
      this.self = null;
      this.vehicleId = null;
    }
    if (delta.hands) {
      this.ingestHands(delta.hands);
    }
  }

  private updateOtherVehicleFromRecord(id: string, rec: Record<string, unknown>): void {
    const prev = this.otherVehicles.get(id);
    const x =
      typeof rec.px === 'number'
        ? rec.px
        : typeof rec.qx === 'number'
          ? dequantiseCoord(rec.qx)
          : prev?.x ?? null;
    const y =
      typeof rec.py === 'number'
        ? rec.py
        : typeof rec.qy === 'number'
          ? dequantiseCoord(rec.qy)
          : prev?.y ?? null;
    if (x === null || y === null) return;
    const cargoCount =
      typeof rec.cargoCount === 'number'
        ? rec.cargoCount
        : Array.isArray(rec.cargo)
          ? rec.cargo.length
          : prev?.cargoCount;
    const chassis =
      typeof rec.chassis === 'string' && ForkliftClassSchema.safeParse(rec.chassis).success
        ? (rec.chassis as ForkliftClass)
        : prev?.chassis;
    const next: NearbyVehicleObservation = {
      ...(prev ?? { id, x, y }),
      id,
      x,
      y,
      ...(typeof rec.angle === 'number' ? { angle: rec.angle } : {}),
      ...(typeof rec.speedNow === 'number' ? { speedNow: rec.speedNow } : {}),
      ...(typeof rec.state === 'string' ? { state: rec.state } : {}),
      ...(typeof rec.battery === 'number' ? { battery: rec.battery } : {}),
      ...(cargoCount !== undefined ? { cargoCount } : {}),
      ...(typeof rec.strategy === 'string' ? { strategy: rec.strategy } : {}),
      ...(chassis !== undefined ? { chassis } : {}),
      ...(typeof rec.driver === 'string' || rec.driver === null ? { driver: rec.driver as string | null } : {}),
      ...(typeof rec.human === 'boolean' ? { human: rec.human } : {}),
      ...(typeof rec.sPts === 'number' ? { points: rec.sPts } : {}),
      ...(typeof rec.sShipped === 'number' ? { shipped: rec.sShipped } : {}),
      ...(typeof rec.deliveries === 'number' ? { deliveries: rec.deliveries } : {}),
      ...(typeof rec.incidents === 'number' ? { incidents: rec.incidents } : {}),
      ...(typeof rec.msg === 'string' ? { msg: rec.msg } : {}),
      ...(rec.tactics && typeof rec.tactics === 'object' ? { tactics: rec.tactics as VehicleTactics } : {}),
      ...(rec.directive === null
        ? { directive: null }
        : rec.directive && typeof rec.directive === 'object'
          ? { directive: rec.directive as AgentDirective }
          : {}),
      ...(typeof rec.commanderId === 'string' || rec.commanderId === null
        ? { commanderId: rec.commanderId as string | null }
        : {}),
      ...(typeof rec.isCommanderSquad === 'boolean' ? { isCommanderSquad: rec.isCommanderSquad } : {}),
      ...(typeof rec.heatRoomCode === 'string' || rec.heatRoomCode === null
        ? { heatRoomCode: rec.heatRoomCode as string | null }
        : {}),
      ...(typeof rec.sway === 'number' ? { sway: rec.sway } : {}),
      ...(typeof rec.swayWarn === 'number' ? { swayWarn: rec.swayWarn } : {}),
    };
    this.otherVehicles.set(id, next);
  }

  private updateSelfFromRecord(rec: Record<string, unknown>): void {
    const x =
      typeof rec.px === 'number'
        ? rec.px
        : typeof rec.qx === 'number'
          ? dequantiseCoord(rec.qx)
          : this.self?.x ?? 4.5;
    const y =
      typeof rec.py === 'number'
        ? rec.py
        : typeof rec.qy === 'number'
          ? dequantiseCoord(rec.qy)
          : this.self?.y ?? 20.5;
    const angle = typeof rec.angle === 'number' ? rec.angle : this.self?.angle ?? 0;
    const speedNow = typeof rec.speedNow === 'number' ? rec.speedNow : this.self?.speedNow ?? 0;
    const battery = typeof rec.battery === 'number' ? rec.battery : this.self?.battery ?? 100;
    const humanCharging =
      typeof rec.humanCharging === 'boolean' ? rec.humanCharging : this.self?.humanCharging;
    const cargoCount =
      typeof rec.cargoCount === 'number'
        ? rec.cargoCount
        : Array.isArray(rec.cargo)
          ? rec.cargo.length
          : this.self?.cargoCount ?? 0;
    const inRange =
      typeof rec.inRange === 'boolean' ? rec.inRange : this.self?.inRange ?? false;
    const shipped = typeof rec.sShipped === 'number' ? rec.sShipped : this.self?.shipped ?? 0;
    const points = typeof rec.sPts === 'number' ? rec.sPts : this.self?.points ?? 0;
    const runMode =
      typeof rec.runMode === 'string' ? (rec.runMode as RunMode) : this.self?.runMode;
    const runStartedAt =
      rec.runStartedAt === null || typeof rec.runStartedAt === 'number'
        ? (rec.runStartedAt as number | null)
        : this.self?.runStartedAt;
    const runEndsAt =
      rec.runEndsAt === null || typeof rec.runEndsAt === 'number'
        ? (rec.runEndsAt as number | null)
        : this.self?.runEndsAt;
    const runPts = typeof rec.runPts === 'number' ? rec.runPts : this.self?.runPts;
    const runDeliveries =
      typeof rec.runDeliveries === 'number' ? rec.runDeliveries : this.self?.runDeliveries;
    const runFinished =
      typeof rec.runFinished === 'boolean' ? rec.runFinished : this.self?.runFinished;
    const stunnedUntil =
      typeof rec.stunnedUntil === 'number' ? rec.stunnedUntil : this.self?.stunnedUntil;
    const streak = typeof rec.streak === 'number' ? rec.streak : this.self?.streak;
    const bestStreak =
      typeof rec.bestStreak === 'number' ? rec.bestStreak : this.self?.bestStreak;
    const combo = typeof rec.combo === 'number' ? rec.combo : this.self?.combo;
    const comboBest = typeof rec.comboBest === 'number' ? rec.comboBest : this.self?.comboBest;
    const runTimeLeft =
      typeof rec.runTimeLeft === 'number' ? rec.runTimeLeft : this.self?.runTimeLeft;
    const onTimePct =
      rec.onTimePct === null || typeof rec.onTimePct === 'number'
        ? (rec.onTimePct as number | null)
        : this.self?.onTimePct;
    const ppm = typeof rec.ppm === 'number' ? rec.ppm : this.self?.ppm;
    const chassis =
      typeof rec.chassis === 'string' && ForkliftClassSchema.safeParse(rec.chassis).success
        ? (rec.chassis as ForkliftClass)
        : this.self?.chassis;
    const sway = typeof rec.sway === 'number' ? rec.sway : this.self?.sway;
    const swayWarn = typeof rec.swayWarn === 'number' ? rec.swayWarn : this.self?.swayWarn;
    const nearMissStreak =
      typeof rec.nearMissStreak === 'number' ? rec.nearMissStreak : this.self?.nearMissStreak;
    const buzzerGraceUntil =
      rec.buzzerGraceUntil === null || typeof rec.buzzerGraceUntil === 'number'
        ? (rec.buzzerGraceUntil as number | null)
        : this.self?.buzzerGraceUntil;
    const honkAt = typeof rec.honkAt === 'number' ? rec.honkAt : this.self?.honkAt;
    const heatRoomCode =
      rec.heatRoomCode === null || typeof rec.heatRoomCode === 'string'
        ? (rec.heatRoomCode as string | null)
        : this.self?.heatRoomCode;
    const commanderId =
      rec.commanderId === null || typeof rec.commanderId === 'string'
        ? (rec.commanderId as string | null)
        : this.self?.commanderId;
    const isCommanderSquad =
      typeof rec.isCommanderSquad === 'boolean'
        ? rec.isCommanderSquad
        : this.self?.isCommanderSquad;
    const prevCargoCount = this.self?.cargoCount ?? 0;
    const guide =
      rec.guide && typeof rec.guide === 'object'
        ? (rec.guide as VehicleObservation['guide'])
        : rec.guide === null || cargoCount !== prevCargoCount
          ? undefined
          : this.self?.guide;

    const fareOffer = rec.fareOffer as { options?: Array<{ orderId?: number; id?: number }> } | null | undefined;
    const fareOfferOrderIds =
      fareOffer && Array.isArray(fareOffer.options)
        ? fareOffer.options
            .map((opt) => (typeof opt.orderId === 'number' ? opt.orderId : opt.id))
            .filter((id): id is number => typeof id === 'number')
        : fareOffer === null
          ? undefined
          : this.self?.fareOfferOrderIds;

    this.self = {
      id: this.vehicleId!,
      x,
      y,
      angle,
      speedNow,
      battery,
      ...(humanCharging !== undefined ? { humanCharging } : {}),
      cargoCount,
      inRange,
      shipped,
      points,
      ...(runMode !== undefined ? { runMode } : {}),
      ...(runStartedAt !== undefined ? { runStartedAt } : {}),
      ...(runEndsAt !== undefined ? { runEndsAt } : {}),
      ...(runPts !== undefined ? { runPts } : {}),
      ...(runDeliveries !== undefined ? { runDeliveries } : {}),
      ...(runFinished !== undefined ? { runFinished } : {}),
      ...(stunnedUntil !== undefined ? { stunnedUntil } : {}),
      ...(streak !== undefined ? { streak } : {}),
      ...(bestStreak !== undefined ? { bestStreak } : {}),
      ...(combo !== undefined ? { combo } : {}),
      ...(comboBest !== undefined ? { comboBest } : {}),
      ...(runTimeLeft !== undefined ? { runTimeLeft } : {}),
      ...(onTimePct !== undefined ? { onTimePct } : {}),
      ...(ppm !== undefined ? { ppm } : {}),
      ...(chassis !== undefined ? { chassis } : {}),
      ...(sway !== undefined ? { sway } : {}),
      ...(swayWarn !== undefined ? { swayWarn } : {}),
      ...(nearMissStreak !== undefined ? { nearMissStreak } : {}),
      ...(buzzerGraceUntil !== undefined ? { buzzerGraceUntil } : {}),
      ...(honkAt !== undefined ? { honkAt } : {}),
      ...(heatRoomCode !== undefined ? { heatRoomCode } : {}),
      ...(commanderId !== undefined ? { commanderId } : {}),
      ...(isCommanderSquad !== undefined ? { isCommanderSquad } : {}),
      ...(fareOfferOrderIds && fareOfferOrderIds.length > 0 ? { fareOfferOrderIds } : {}),
      guide,
    };
  }
}
