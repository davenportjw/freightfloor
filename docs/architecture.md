# Architecture: Freight Floor

## Overview

**Freight Floor** (`freightfloor.com` · `https://github.com/davenportjw/freightfloor`) is an authoritative, always-running, multiplayer distribution network built on Google Cloud Run (`davenporter-freightfloor`), Firestore, Pub/Sub, and Vertex AI (`gemini-3.5-flash-lite`).

Rather than placing 128 forklifts onto a single gridlocked warehouse floor, the network shards players across **four regional warehouse sites**, each with its own deterministic floor layout (`buildMap(tier, siteId)`), storage district arrangement, visual color palette, and 3D isometric cargo models (`SITE_THEMES`):
- **DEN-1 — Rocky Mountain Freight Hub** (`site-den-1`): Primary home site (`min=0`, `IDLE_POLICY=break`, 20 default AI agents; wakes on demand when a player joins and scales to zero when empty). Classic 3-column × 2-band rack layout with banded freight cartons (`cargoKind: 'boxes'`, `DEN-*` SKUs).
- **SLC-2 — Bonneville Hydroponics & Nursery** (`site-slc-2`): Overflow shard (`min=0`, `IDLE_POLICY=break`, 12 default AI agents). 4-column × 2-band botanical conservatory layout with terracotta planters and living foliage (`cargoKind: 'plants'`, `BOT-*` SKUs).
- **PHX-3 — Sonoran Silicon & Solar Fab** (`site-phx-3`): Overflow shard (`min=0`, `IDLE_POLICY=break`, 12 default AI agents). 2-column × 3-band cleanroom wafer fab layout with FOUP wafer pods and cryo-cooling Dewars (`cargoKind: 'tech'`, `FAB-*` SKUs).
- **ABQ-4 — Mesa Verde Kiln & Artisan Works** (`site-abq-4`): Overflow shard (`min=0`, `IDLE_POLICY=break`, 12 default AI agents). Asymmetric 3-column × 3-band artisan kiln layout with adobe pottery and turquoise-glazed ceramics (`cargoKind: 'artisan'`, `KLN-*` SKUs).

Each site shard runs an authoritative **10 Hz simulation loop** (`packages/sim`) on a dedicated Cloud Run service (`max=1` instance per site service) to guarantee a single authoritative world owner and stable address. Each shard supports up to **32 concurrent human/pilot drivers** (plus up to 28 AI agents, expanding up to `FLEET_CAP = 60` vehicles at facility Tier 6) and up to **300 total WebSocket connections** (including spectators).

**Wall clock in the sim.** The sim runs on game time (`w.t`). The site server sets `world.wallMs = Date.now()` before every `tick`, and day-keyed features (the Daily Shift's `dailyKey` / modifier via `worldDayKey`) read it instead of calling `Date.now()` directly, so tests can pin a UTC day. `wallMs` is host state and is not serialized into snapshots.

**Brain scheduling.** `AgentBrainScheduler.drainQueue` dispatches each `DecisionRequest` into its own concurrency slot, up to `MAX_CONCURRENT_BRAIN_CALLS`. A slot is freed as soon as its request settles. The background tick calls `drainQueue(..., { wait: false })`, so a slow or hung Gemini call never blocks other agents' decisions or the next tick. Each Vertex call:
- has a hard 4 s abort (`BRAIN_CALL_TIMEOUT_MS`);
- sends the per-kind `responseSchema`;
- gets at most `BRAIN_MAX_ATTEMPTS = 2` attempts.

A failure in the budget check or prompt rendering is recorded as a brain failure (`brainError`) rather than as an unhandled rejection. `GEMINI_MODEL` is validated at boot (`resolveGeminiModel`) against `ALLOWED_GEMINI_MODELS`. An unknown model fails startup.

```mermaid
flowchart LR
  subgraph Browser["Browser: Vite + Three.js WebGL + DOM HUD"]
    UI["Unified Three.js WebGL stage (+ Canvas2D fallback) + HUD + own-vehicle prediction"]
  end
  subgraph Lobby["Public Gateway: warehouse-lobby (autoscale 0-3)"]
    ST["Static client assets"]
    JN["POST /api/join: pick site, return lobby ws URL + ticket"]
    NB["GET /api/network: sites, players, network leaderboard"]
    WSP["WS Reverse Proxy (/ws?site=<siteId>): OIDC + x-warehouse-proxy"]
  end
  subgraph Shards["Private Cloud Run Shards (IAM: warehouse-lobby only)"]
    S1["site-den-1 (min=0, breaks when empty)"]
    S2["site-slc-2 (min=0, breaks when empty)"]
    S3["site-phx-3 (min=0)"]
    S4["site-abq-4 (min=0)"]
  end
  FS[("Firestore: directory, snapshots, hall, journal, players, budget ledger")]
  PS{{"Pub/Sub: site-transfers"}}
  GEM["Vertex AI gemini-3.5-flash-lite (global)"]
  UI -- "HTTPS + WebSocket (/ws?site=)" --> Lobby
  WSP -- "OIDC + HMAC Proxy" --> S1 & S2 & S3 & S4
  JN --> FS
  S1 & S2 & S3 & S4 -- "heartbeat, snapshot, hall" --> FS
  S1 & S2 & S3 & S4 <--> PS
  S1 & S2 & S3 & S4 <--> GEM
```

---

## Monorepo Module Layout

Each workspace is split into focused, cycle-free modules (verified by `@warehouse/ast-sidecar` with zero file cycles):

| Workspace | Entry Façade | Modular Layout |
|---|---|---|
| `@warehouse/protocol` | `packages/protocol/src/index.ts` | `constants.ts`, `sites.ts` (`SITE_THEMES`), `quantize.ts`, `daily.ts`, `calendar.ts`, `cosmetics.ts`, `modes.ts`, `brain.ts`, `a2ui.ts`, `http.ts`, `wsClient.ts`, `wsServer.ts`. |
| `@warehouse/sim` | `packages/sim/src/engine.ts`, `trials.ts` | `engine/{tick,humanStep,aiStep,vehicles,orders,putaway,fare,fareChoice,cards,chassis,siteRules,crises,daily,coopWaves,heats,commander,dispatchersCall,commands,incidents,navigation,lifecycle,brainSeams,helpers,constants,rng}.ts`; leaf `trialTypes.ts` shared across `trials.ts`, `trialMechanics.ts`, `trialChallenges.ts`, `trialSitePacks.ts`, `trialShareCode.ts`, and `trialGhost.ts`. |
| `@warehouse/site` | `apps/site/src/server.ts` | `server/{auth,constants,deltaEncoder,httpRoutes,lifecycle,wsHandler}.ts`, plus `brain.ts`, `brain-decisions.ts`, `armor-pipeline.ts`, `cosmetics.ts`, `coopHall.ts`, `dispatchersCall.ts`, `governance.ts`, `persistence.ts`, `public-id.ts`. |
| `@warehouse/lobby` | `apps/lobby/src/index.ts` | `lobby/{constants,dailyBoard,heatRooms,commanderBoard,placement,queueStore,resumeCodes,routes,security,wsProxy}.ts`, plus `agents.ts`, `agentDiscovery.ts`, `trials.ts`. |
| `@warehouse/client` | `apps/client/src/main.ts`, `trials/main.ts` | `wsRouter.ts` (inbound WS dispatch + `onWelcome`/`onDelta`/`onSimEvent`/`onSiteChanged` hooks), `sessionActions.ts` (join/switch/relocate/queue/mode/pref actions), `webmcp.ts` (`WebMcpActionBridge` read-only + interactive browser WebMCP tools), `dailyGhostRecorder.ts`, `state.ts` + `state/{storage,selectors,delta}.ts`, `ui/types.ts` (cycle-free UI leaf), `styles.css` + `styles/{tokens,siteThemes,layout,hudDrive,hudFloor,modals,agentDesigner,wardrobe,coop,heats,modePicker,commander,responsive}.css` (`@layer` cascade, zero Tailwind, synced via `body[data-site]`), `webgl/*`, `render/*`, `fpv/*`, and `audio/*`. |
| `@warehouse/agent-sdk` | `packages/agent-sdk/src/index.ts` | `client.ts` (`FreightFloorAgentClient` supporting BYO `ffa_` keys & lobby guest joins, Wave 2 Co-Op/Heat/Commander/chassis/order methods & `observe()` state), `pilot.ts` (local 10 Hz `PilotLoop` steering/lift/charging). |
| `@warehouse/mcp-server` | `packages/mcp-server/src/index.ts`, `cli.ts` | Zero-dep JSON-RPC 2.0 MCP server (`freightfloor-mcp`, stdio + `127.0.0.1` `--http` Streamable HTTP `POST /mcp`): `protocol.ts`, `session.ts`, `tools.ts` (Driver `PilotLoop`, Co-Op/Heats, Shift Commander squad, boards), and `trialSolver.ts` (deterministic headless Floor Trials solver on `@warehouse/sim`). |

---

## Sharding, Gateway Isolation & Join Routing

Clients connect **exclusively** to the public `warehouse-lobby` service (`min=0, max=3`), which serves the static Vite + Three.js WebGL + DOM HUD frontend (with a lean Canvas2D fallback), coordinates shard placement via `POST /api/join`, and reverse-proxies authenticated WebSocket streams (`/ws?site=<siteId>`) to the private regional site engines (`site-den-1`, `site-slc-2`, `site-phx-3`, `site-abq-4`). Backend site engines are never publicly exposed (`allUsers` is not granted `roles/run.invoker`) and require both a Google Cloud OIDC ID token and a domain-separated `x-warehouse-proxy` HMAC header.

Both WebSocket hops negotiate **`permessage-deflate`** (`WS_PER_MESSAGE_DEFLATE` in `@warehouse/protocol`: zlib level 1, context takeover, 256-byte threshold): the site's `WebSocketServer` accepts the offer from the lobby's upstream `ws` client, and the lobby's `WebSocketServer` accepts the browser's offer. In a 32-driver + 20-agent bench, the 10 Hz `delta` stream averaged ~294 KB/s per driver uncompressed vs ~22 KB/s compressed (−92% egress on each hop), for ~0.14 extra CPU cores on the shard. `GET /api/network` serves the cross-site leaderboard from a 30 s per-instance cache (`TOP_PLAYERS_CACHE_TTL_MS`) backed by a ranked `orderBy('totalScore','desc').limit(20)` query.

**Search & answer-engine metadata (SEO / GEO).** Freight Floor ships three canonical HTML entrypoints (`/`, `/trials.html`, and `/agents.html`), all listed in `/sitemap.xml` and carrying self-referencing `<link rel="canonical">`, `robots`, Open Graph / Twitter `summary_large_image` tags (`/og-image.jpg`, 1200×630), and `<noscript>` summaries (with `index.html` also carrying a schema.org JSON-LD `@graph` for `WebSite`, `VideoGame`+`WebApplication`, and `Organization` Davenporter). `/llms.txt` (static, `apps/client/public/llms.txt`) is a markdown summary for LLM crawlers, referenced from `<link rel="alternate">` and a comment in the lobby's `/robots.txt`. To keep Google Search Console free of duplicate/soft-404/non-HTML indexing noise, the lobby's `onRequest` hook 301-redirects plain-HTTP public requests (`CF-Visitor` / `X-Forwarded-Proto: http`) to `https://` and normalizes `/index.html` → `/`, `/agents[/]` → `/agents.html`, and `/trials[/]` → `/trials.html`; `onSend` emits HSTS on HTTPS public hosts and `X-Robots-Tag: noindex, nofollow` on raw `*.run.app` origins as well as `/llms.txt`, `/api/*`, and `/healthz*`, while `agentDiscovery.ts` emits `X-Robots-Tag: noindex, nofollow` on its published machine-readable discovery routes (`/openapi.json`, `/auth.md`, and published `/.well-known/*` endpoints, linked with `rel="nofollow"` from `/agents.html`); and `setNotFoundHandler` returns real `404` responses (never `200 index.html`) for unknown paths, dotfiles, and missing assets.

**Agent discovery (isitagentready.com) & BYO External Agents (`@warehouse/agent-sdk`).** `apps/lobby/src/agentDiscovery.ts` publishes machine-readable descriptions of the lobby API, built per request from the public origin: `/.well-known/api-catalog` (RFC 9727 linkset → `/openapi.json`, `docs/protocol.md`, `/healthz/`), `/openapi.json` (OpenAPI 3.1 for `GET /api/network`, `GET /api/daily`, `POST /api/agents/register`, `POST /api/agents/join`, `GET /api/agents/leaderboard`, `GET /healthz/`), `/.well-known/agent-skills/index.json` + `freightfloor/SKILL.md` (digest computed from the served bytes), `/.well-known/ai-catalog.json` (ARD, `Access-Control-Allow-Origin: *`), `/.well-known/poppy.json` (website-only), and `/auth.md` (public reads need no credentials; BYO external forklift agents register a personal `ffa_...` bearer key). `GET /` carries RFC 8288 `Link` headers and `Vary: Accept`; with `Accept: text/markdown` it returns `llms.txt` plus an agent-links section as `text/markdown`. `robots.txt` adds `Content-Signal: search=yes, ai-input=yes, ai-train=yes` and an `Agentmap:` line, and unpublished `/.well-known/*` paths return a real `404`. External agents drive via `packages/agent-sdk` (`FreightFloorAgentClient` + local 10 Hz `PilotLoop`, exposing `orders`, `hazards`, `chargers`, `offerCards`/`activeCards`, `activeCrisis`, `coopWave`, `heatRoom`, `commanderSquad`, `evicted`, `charge` action, reverse-first stuck escape, clear-corridor boost gating, and Wave 2 Co-Op/Heat/Commander/chassis actions) on their own compute/LLM budget: `apps/lobby` enforces 1 active forklift per key (releasing pending holds early when a site heartbeat reports the agent in its bounded `recentExternalDisconnects` array) and `MAX_EXTERNAL_AGENTS_PER_SITE` (default `4`), while `apps/site` preserves full light/full-delta run telemetry for external-agent vehicles, rejects `nlCommand` / `agentCommand` text (`external_agent_llm_disabled`), and pauses house-bot Vertex AI brain loops when only external agents are connected. External AI agents can also play via the local zero-dep **`@warehouse/mcp-server`** (`freightfloor-mcp`, JSON-RPC 2.0 over `stdio` or `127.0.0.1` `--http` `POST /mcp`), which wraps `FreightFloorAgentClient` + `PilotLoop` for Driver play, Co-Op Waves, Blitz Heats, Shift Commander 3-truck squads, and deterministic headless Floor Trials (`list_floor_trials`, `inspect_trial_level`, `simulate_trial_plan` on real `@warehouse/sim` physics) plus `freightfloor://*` resources; `/agents.html` and `SKILL.md` document local stdio setup (nothing advertises a hosted remote OAuth MCP server or DNS-AID records on the lobby). In the browser, `apps/client/src/webmcp.ts` registers read-only (`get_warehouse_network`, `get_daily_shift_leaderboard`, `get_how_to_play`, `get_live_session_state`) and bridge-gated interactive WebMCP tools (`switch_game_mode`, `choose_order`, `toggle_copilot`, `set_chassis`, `start_coop_wave`, `vote_coop_perk`, `start_commander_run`, `command_squad_truck`, `honk`) via `WebMcpActionBridge` when `document.modelContext` (or `navigator.modelContext`) is present.

```mermaid
sequenceDiagram
  participant C as Client
  participant L as Lobby Gateway (Public)
  participant F as Firestore directory
  participant S as Site Shard (Private IAM)
  C->>L: POST /api/join {name?, clientId, prefer?}
  L->>F: read sites (state, drivers, heartbeat)
  L->>L: choose placement site under 32 drivers, else wake a site on break
  L-->>C: {siteId, wsUrl (/ws?site=<siteId>), ticket (HMAC, 60 s), expiresAt}
  C->>L: WS /ws?site=<siteId> -> hello {ticket}
  L->>S: WS /ws (Authorization: Bearer <OIDC>, x-warehouse-proxy: <HMAC>)
  S->>S: verify proxy header + ticket, attach player, end break if needed
  S-->>L: welcome {you, snapshot (own hand only), limits}
  L-->>C: welcome {you, snapshot (own hand only), limits}
  S->>F: heartbeat {drivers, spectators, state, maxDrivers} every 5 s
```

### Delta fan-out

- **Light deltas** (9 of every 10 background ticks) are one shared JSON payload broadcast to every socket.
- **Full deltas** (1 Hz) share one serialized head plus shared `stats` (including the Strategy Board, recomputed at most once per second). The site then splices per-connection fields into each frame: the recipient's own card hand only; `seriesAppend` / `history` / `hall` sent incrementally against what that socket already has; and the sparse `heat` layer every 2 s, but only to sockets that sent `{type:'layers', traffic:true}`. Inspector detail (`tactics`, `path`, `decision`, …) rides on full deltas only. See `docs/protocol.md` §3.2.

### Placement Order & Cross-Site Surge Relocation
When a player requests `POST /api/join { name, clientId, prefer?, runMode? }`:
1. **Mode-Aware Shard Caps**:
   - **Free Range (`runMode === 'freerange'`)**: Soft-capped at **`FREE_RANGE_SOFT_CAP = 26`** drivers per shard so each shard reserves **4–6 open slots** for 3-Minute Blitz players. If all live shards have `>= 26` drivers, `/api/join` wakes a `'break'` shard first before falling back to any live shard with `< 32` drivers.
   - **3-Minute Blitz (`runMode === 'blitz'`, default)**: Routes to the warmest live shard with `< 30` drivers (`FREE_RANGE_HARD_CAP = 30`, or `< 32` when `prefer` is explicitly requested) so Blitz players always land in active, populated warehouses.
2. **Cross-Site Surge Relocation (`relocationOffer` → `acceptRelocation` → `relocateShard`)**:
   - Every 10 seconds (`checkSurgeRelocation`), if a shard's active human driver count reaches `>= 26` (`FREE_RANGE_SOFT_CAP`), the site server identifies a target shard with `< 20` drivers (or on `'break'`) and sends a non-intrusive `{ type: 'relocationOffer', toSiteId, toSiteName, bonusPts: 75, expiresAt }` to up to `activeDrivers - 24` eligible `'freerange'` human drivers (90 s cooldown per player).
   - Accepting the offer (`{ type: 'acceptRelocation', toSiteId }`) immediately awards **`+75` Surge Relocation Bonus points** (`RELOCATION_BONUS_PTS = 75`), persists them to `players/{clientId}`, mints a signed HMAC carry-over `ticket` containing `{ carryPts, carryDeliveries, carryStreak, carryCards, relocationBonus: 75, runMode: 'freerange' }`, and sends `{ type: 'relocateShard', siteId, wsUrl, ticket, expiresAt, bonusPts: 75 }`.
   - The client seamlessly reconnects to the target shard using the pre-minted ticket, and the receiving shard restores the driver's score, deliveries, streak, and active/completed skill cards onto their new vehicle.

### HMAC Join Tickets & Gateway Proxy Headers
- Join tickets are signed by the lobby (and by site shards on surge relocation) using an HMAC secret stored in Google Cloud Secret Manager (`ticket-hmac-key`), valid for **60 seconds**, with domain separation (`warehouse-join-ticket-v1:`).
- Tickets bind `{ clientId, name, siteId, exp }` (plus optional surge relocation carry-over fields) so clients cannot bypass the lobby's rate limits, name hygiene, or 32-driver shard capacity.
- When proxying a WebSocket upgrade to a backend site engine, `warehouse-lobby` attaches an OIDC ID token (`Authorization: Bearer <token>`) for Cloud Run IAM (`roles/run.invoker`) plus a short-lived `x-warehouse-proxy` header signed with domain separation (`warehouse-proxy-header-v1:`). Backend site engines reject any direct connections or debug API probes that lack proxy authentication.
- On `SIGTERM` (e.g., Cloud Run instance rotation), a site writes a v5 snapshot to Firestore and closes all WebSockets with code `4001` ("reconnect via lobby"). Reconnecting clients pass `prefer: currentSiteId` to `/api/join` and seamlessly resume on the same shard.
- Client reconnects (`apps/client/src/net.ts`) use exponential backoff (500 ms doubling to 8 s) with ±30% jitter (`backoffDelay`, `RECONNECT_JITTER`) so a fleet of clients dropped together does not reconnect in lockstep. The attempt counter resets only when a `welcome` arrives (a socket that opens and is immediately closed keeps backing off). Policy closes — `4003` (bad/consumed ticket, wrong site, rejected name, auth timeout) and `4008` (site full) — wait at least `POLICY_CLOSE_RETRY_MS` (15 s) and say why ("Site full: …" / "Connection rejected: …"). Idle spectator disconnects (`4009`, after `SPECTATOR_IDLE_MS`, default 5 min) and hidden non-driving tabs (`HIDDEN_TAB_DISCONNECT_MS`, 90 s) pause auto-reconnect (`NetStatus.kind === 'paused'`) until the user returns or interacts, preventing abandoned tabs from keeping shards awake. Overlapping joins (a site switch while a reconnect is in flight, a rename, Run again) are sequenced: each `join()` aborts the previous lobby request, a superseded join rejects with `StaleJoinError` (ignored by callers), and only the newest join opens a socket. A join for a different site (switch, `relocateShard` ticket) always opens a fresh socket; the client re-sends `hello` on an already-open socket only when it is for the same site.
- A site socket still in `CONNECTING` after `CONNECT_TIMEOUT_MS` (10 s) — a handshake that never reaches the server — is abandoned and retried the same way, so the HUD shows "Retrying in Ns · Connecting to DEN-1 timed out" instead of hanging on "Connecting…".

### FIFO Waiting Queue, Seat Claim Leases, Driver Eviction & Dynamic Overflow Scaling
When all live shards reach their 32-driver cap (128+ concurrent players across the 4 baseline shards), the lobby and site servers coordinate fair seat rotation and elastic overflow capacity:
1. **FIFO Waiting Queue & Spectator Placement (`POST /api/join`, `GET /api/queue`, `POST /api/queue/claim`, `POST /api/queue/leave`)**:
   - When every live shard is at capacity, `POST /api/join` connects the player immediately as a spectator on a live shard (`role: 'spectator'`) and returns a `queue` status payload (`state: 'queued'`, `position`, `etaSec`, `queueSize`).
   - While queued, the client polls `GET /api/queue?clientId=<id>` every 3 seconds (`QUEUE_POLL_MS = 3_000`) to refresh queue position and estimated wait time. Players can leave the queue via `POST /api/queue/leave`.
2. **20-Second Seat Claim Leases (`state: 'ready'`)**:
   - As driver slots open on any shard, the lobby advances the FIFO queue and grants the head-of-line player a **20-second seat reservation lease** (`state: 'ready'`, `assignedSiteId`, `leaseExpiresAt`).
   - If the player has **Auto-join when ready** enabled (`autoClaimSeat`, default `true`) or clicks **🚜 Take Driver Seat Now `F`**, the client calls `POST /api/queue/claim` to mint a driver join ticket (`role: 'driver'`) and switches directly into the reserved cockpit. Unclaimed leases expire after 20 seconds and pass to the next queued spectator.
3. **Automatic Post-Run & AFK Driver Eviction (`runEvicted`)**:
   - **Post-Run Slot Release**: When a driver's 3-Minute Blitz run finishes (`reason: 'run_complete'`), the site server immediately despawns their temporary player vehicle (`DRV-*`), releases their driver slot (`drivers` count decrements immediately), converts their connection to spectator mode, and sends `{ type: 'runEvicted', vid, reason: 'run_complete' }`. Starting another run (`retryNewRun`) requests a fresh seat via `POST /api/join` (`role: 'driver'`), placing the player at the back of the FIFO waiting line if all shards are full.
   - **60-Second AFK Timeout**: Any human driver who sends no steering, interaction, or command input for **60 seconds** is evicted from their driver seat (`reason: 'afk_timeout'`), freeing the slot for waiting players.
   - **Free-Range 5-Minute Contention Lease**: Under queue contention (`drivers >= 28`), Free-Range sessions are bounded by a **5-minute contention lease** (`reason: 'freerange_lease_expired'`) so a single sandbox driver cannot hold a cockpit indefinitely while others are waiting in line.
4. **Dynamic Overflow Warehouse Scaling (`MAX_WAREHOUSES`, `QUEUE_SCALE_THRESHOLD`)**:
   - Configured via `MAX_WAREHOUSES` (default `8`) and `QUEUE_SCALE_THRESHOLD` (default `8`) on `warehouse-lobby`.
   - When the waiting queue reaches `QUEUE_SCALE_THRESHOLD` and additional overflow shards are configured below `MAX_WAREHOUSES`, the network dynamically activates overflow warehouse shards (such as `den-2`, `slc-3`, `phx-4`, `abq-5`). Overflow shards inherit their regional base archetype's layout, visual palette, and cargo specialty via `getCanonicalBaseSiteId(siteId)`.
5. **Multi-Instance Queue Consistency (`FirestoreLobbyStore.runQueueTransaction`)**:
   - Every queue mutation (enqueue, prune, seat allocation, lease claim, direct driver admission, leave, status heartbeat) runs inside one Firestore transaction that reads the `queue_meta/allocator` ledger doc plus the whole `queue` collection, buffers writes, and bumps the ledger `version` when anything changed. Concurrent lobby instances therefore conflict and retry instead of double-allocating the last seat; queue `position`/`totalQueued` come from the transaction snapshot.
   - **Seat holds**: a lease claim or direct driver admission leaves a `state: 'claimed'` queue entry with `leaseExpiresAt = now + SEAT_HOLD_MS` (45 s). Holds count against a site's capacity only until the driver actually connects: queue prune deletes a hold as soon as a site heartbeat written after the hold was granted (`updatedAt >= leaseExpiresAt - SEAT_HOLD_MS`) lists the driver in its connected roster (`StoredSiteDoc.connectedDriverClientIds` — the raw heartbeat list, excluding the lobby's own pending assignments). The full 45 s window applies only to no-shows. A lagging pre-grant heartbeat (e.g. the player's previous run) never releases a hold. Claimed entries are invisible to queue status (reported as `expired`).
   - Firestore queue read/transaction failures are surfaced as HTTP `503 { error: 'queue_unavailable' }`; an empty queue collection is authoritative, and there is no silent in-memory fallback.


---

## Factory Break State Machine

To control Vertex AI Gemini brain costs and allow overflow shards (`slc-2`, `phx-3`, `abq-4`) to scale to zero when unused, each site runs a phase state machine controlled by `IDLE_POLICY`:
- `IDLE_POLICY=run` / `warm`: Never enters factory break; runs 24/7 at 1× speed.
- `IDLE_POLICY=break` (all four production shards): Transitions to break when empty.

Independently of `IDLE_POLICY`, Gemini brain requests pause once a site has had 0 connected sockets for `IDLE_BREAK_MS` (default **90 s**, `DEFAULT_IDLE_BREAK_MS`). A lobby `POST /internal/wake` counts as human activity and restarts that window.

```mermaid
stateDiagram-v2
  [*] --> running
  running --> winding_down: no sockets for IDLE_BREAK_MS (90 s) AND idlePolicy = break
  winding_down --> break: agents parked or 60 game-min cap
  break --> resuming: a player connects
  resuming --> running: 10 s countdown
  winding_down --> running: a player connects
```

| Phase | Behavior |
|---|---|
| `running` | Normal 10 Hz tick loop. Orders spawn, Gemini brains make asynchronous decisions, and shift timers advance. |
| `winding_down` | Triggered after `IDLE_BREAK_MS` (default 90 real seconds) with 0 connected sockets when `IDLE_POLICY=break` (or via `setPhase`). No new orders are posted and no new Gemini brain requests are emitted. Agents finish deliveries currently on their forks, then park at chargers or the break room. If a player connects during `winding_down`, the site returns immediately to `running`. |
| `break` | Entered once all agents are parked or after a 60 game-minute wind-down cap. The game clock freezes (including order due times and the shift timer). The site persists a v5 snapshot to Firestore. Gemini brain spend drops to zero, and on `min=0` shards the Cloud Run instance can scale to zero. |
| `resuming` | When a player connects to a site in `break`, the shard restores its latest Firestore snapshot (if cold-starting), broadcasts a `phase` message ("Shift resumes in 10 s"), counts down 10 real seconds, and transitions to `running`. |

Every phase transition is recorded in the site's event log (e.g., `"Factory break started at 14:20, 0 players"`).

---

## Cross-Site Pallet Transfers

Sites are connected into a single distribution network via Google Cloud Pub/Sub (`site-transfers` topic):
1. **Outbound Transfer (`TransferOut`)**: A portion of generated orders at each site have `dest: { siteId }` (targeting a sibling site) and must be delivered to one of the two east **transfer bays** marked `→ network`.
2. **Pub/Sub Publish**: When a vehicle drops a transfer order at an east transfer bay, the sim emits a `TransferOut` event. The site server publishes a `Transfer` message to the `site-transfers` Pub/Sub topic with attribute `toSite = "<destSiteId>"`. A transfer leaves `world.outboundTransfers` only after its publish succeeds. If a publish fails, the transfer stays at the head of the queue and is retried after `TRANSFER_PUBLISH_RETRY_MS` (5 s), so freight is never lost; the error is logged once per failure streak plus a one-line summary at most once a minute (no per-tick stack traces). Only one publish loop runs at a time (`transferPublishInFlight`).
3. **Filtered Pull Delivery**: Each site has a filtered Pub/Sub **pull** subscription `site-transfers-<siteId>` (`attributes.toSite = "<siteId>"`, 7-day retention, never expires). The running main shard streams-pulls it (`CloudPersistenceStore.subscribeTransfers`, flow control 16 outstanding) as `warehouse-site@`, which holds `roles/pubsub.subscriber` on its subscriptions only. Push delivery was removed because every inbound transfer woke the destination shard and kept its always-on-CPU instance billed; with pull, a scaled-to-zero shard leaves transfers queued and drains them when it next boots for a human. Nacked messages retry with backoff (`5s` to `60s`) up to 10 times before routing to `site-transfers-dlq`; a non-retryable stream error (e.g. missing subscription) is logged once and the stream reopens with capped backoff (5 s to 5 min).
4. **Inbound Stowage (`receiveTransfer`)**: Pulled payloads go through the same `ingestTransferPayload` path as `POST /internal/transfer` (which is kept for manual/legacy push delivery and still verifies the Pub/Sub OIDC token: audience `TRANSFER_PUSH_AUDIENCE` or `https://<host>/internal/transfer`, `email == PUBSUB_PUSH_SERVICE_ACCOUNT`, `email_verified`). The site calls `receiveTransfer(world, transfer)` idempotently by `transfer.id` and acks every outcome except a handler exception (invalid payloads are acked as poison; duplicates are no-ops). The dedupe set `world.receivedTransferIds` is FIFO-capped at `MAX_RECEIVED_TRANSFER_IDS = 2000`; it is pruned after each receive and before each snapshot. This spawns an inbound pallet at a west dock worth a **+5 point bonus** to whoever stows it. The subscription is closed before the shutdown snapshot so every acked transfer is persisted.

---

## Firestore Collections

All persistent state is stored in Firestore Native (`us-central1`):

| Collection / Document Path | Purpose & Lifecycle |
|---|---|
| `sites/{siteId}` | Live shard directory entry and heartbeat (updated every 5 s and on connect/disconnect): `{ id, state, phase, drivers, spectators, tier, shipped, wsUrl, driverClientIds, commanderClientIds, externalAgentClientIds, recentExternalDisconnects, updatedAt }`. `commanderClientIds` is internal-only (never exposed on `/api/network`) so multi-tab `POST /api/join` skips driver-lease/queue allocation for active Shift Commanders. `recentExternalDisconnects` is a bounded array (`{ id, at }[]`, 60 s retention) so Firestore `merge: true` replaces it atomically without unbounded key growth. A site is considered live by the lobby only if `updatedAt` is `< 15 s` old. |
| `sites/{siteId}/snapshots/{snapshotId}` | Serialized v5 world state (`latest` document updated every 60 s, at shift change, on entering `break`, and on `SIGTERM`). |
| `sites/{siteId}/hall/{entryId}` | Site-specific Hall of Fame shift records and top scores. |
| `journal/{entryId}` | Decision and prompt-armor audit journal (`model`, `kind`, `latencyMs`, `tokens`, `reason`, or armor verdict). Configured with a **7-day Firestore TTL policy** on the `expireAt` field. |
| `players/{clientId}` | Cross-site player profile: `{ clientId, name, lifetimePoints, deliveries, transfersCompleted, strikes, mutedUntil, updatedAt, resumeTokenHash?, firstSeenDay?, lastSeenDay?, activeDays?, masteryStats?, equippedCosmetics?, trialStars? }`. Shift points remain on the shard; lifetime stats and mastery cosmetics follow `clientId` across site transfers and power `GET /api/profile/cosmetics`. `resumeTokenHash` is the SHA-256 of the player's resume code (written/backfilled by the lobby) used for cross-device resume lookup. `firstSeenDay` / `lastSeenDay` (UTC `YYYY-MM-DD`) and `activeDays` are the return-visit ledger, advanced at most once per day by the lobby's transactional `recordVisit` on human joins and read by `npm run report:retention`. |
| `daily/{dayKey}/daily_scores/{clientId}` | Daily Shift leaderboard scores and optional compressed 5 Hz ghost tracks (`track`, `<= 24 KB`, base64url) written server-side via authoritative WS `submitDailyGhost` and read by `GET /api/daily` and `GET /api/daily/ghosts` (30-day Firestore TTL via `expireAt`). |
| `sites/{siteId}/coop_hall/{entryId}` | Co-Op Shift Quota Waves Hall of Fame entries (`highestWave`, `score`, `mutators`, `drivers`, `completedAt`), queried by `GET /api/coop/hall`. |
| `commander_scores/{clientId}` | Shift Commander 3-truck AI squad best shift scores (`commanderPublicId`, `commanderName`, `siteId`, `score`, `deliveries`, `incidents`, `squadSpecs`, `completedAt`), served by `GET /api/commander/leaderboard`. |
| `trials/{levelId}_r{rev}/runs/{clientId}` | Floor Trials shared ghost runs across all 36 regional levels: each player's fastest plausible run on a level rules revision `{ publicId, name, time, stars, strikes, track, updatedAt }` (`track` = `encodeGhost` base64url, about 5–6 K chars for 90 s). Written only by the lobby (`POST /api/trials/:levelId/runs`, transaction that keeps the faster run) and read by `GET /api/trials/:levelId/ghosts` and `GET /api/trials/weekly`. Single-field automatic indexes only; no TTL. |
| `heat_rooms/{roomCode}` | Synchronized Blitz Heat lobby directory (`FirestoreHeatRoomRegistry` in production; in-memory `HeatRoomRegistry` in dev/tests) coordinating `POST /api/heats`, `GET /api/heats`, `GET /api/heats/:roomCode`, scheduled 4-min UTC public heats, and private `?room=XXXX` invite codes across multi-instance `warehouse-lobby` replicas using per-room transactions and automatic Firestore TTL on `expireAt`. |
| `queue/{clientId}` | Lobby FIFO seat queue entries (`queued`, `ready` lease, or `claimed` seat hold). Mutated only inside Firestore transactions. |
| `queue_meta/allocator` | Queue allocator ledger (`version`, `updatedAt`) read and bumped by every queue transaction so concurrent lobby instances serialize. |
| `budget/{yyyy-mm-dd}` | Global daily Vertex AI spend ledger shared across all sites (`max $10/day` agent cap, with a dedicated `$1.50/day` cap for `nlCommand` typed orders). `CloudPersistenceStore` buffers usage in memory and writes it every 10 s (`BUDGET_FLUSH_INTERVAL_MS`) with `FieldValue.increment` (merge set). It runs no per-call transaction and flushes again on shutdown. `checkBudget` reads a cached doc (refreshed in the background, `BUDGET_CACHE_TTL_MS = 10 s`) plus this instance's unflushed delta. Usage is recorded once per decision, after the retry loop, and a ledger failure never re-calls Gemini. |

---

## Unified Three.js WebGL Engine, Shared Presentation & Web Audio

Both Regular Play (`apps/client/src/main.ts`) and Floor Trials (`apps/client/src/trials/main.ts`, `/trials.html`) render through a single **Unified Three.js WebGL Engine** (`apps/client/src/webgl/unifiedRenderer.ts`, `UnifiedWebGLRenderer`) backed by a shared, clock-safe `PresentationState` (`apps/client/src/render/presentationState.ts`) and a lean Canvas2D fallback (`apps/client/src/renderer.ts`, `WarehouseRenderer`).

Every world object still has **one procedural geometry model across every camera** — there is no baked sprite atlas. The shared scenery builders (`render/scenery.ts`, `render/trucks.ts`, `render/liftGeometry.ts`) emit primitives into `fpv/boxSink.ts` (`PrimRecorder` with `roleToMaterial` finish tags) for GPU-instanced WebGL rendering, and into the Canvas2D `Painter` when the lean 2D fallback is active.

1. **Unified Three.js Scene, Chase Cam & Camera Morph (`apps/client/src/webgl/{unifiedRenderer,isoCameraMath,postfx,bevelGeo,puddleShader}.ts`)**:
   - `UnifiedWebGLRenderer` manages one `THREE.WebGLRenderer` (`canvas.world-gl`, setting `data-view="iso" | "chase" | "cab"` and toggling `.cab-canvas` strictly in Cab View), one `THREE.Scene`, and one stacked transparent 2D overlay canvas (`canvas.world-overlay`).
   - **Orthographic 2:1 Iso** (`Fixed Floor` & `Heading-Up` / `Forklift Up`): `syncOrthoIsoCamera` (`webgl/isoCameraMath.ts`) locks the orthographic Three.js camera to exact `< 1e-4 px` floor parity with `render/iso.ts` (`TW = 64, TH = 32`, `rotateGrid`, `headingUpRotation(angle) = -3π/4 - angle`, `HEADING_UP_ANCHOR_Y = 0.78`), with full pan, pinch-zoom, wheel zoom, vehicle picking, and cone-tile interaction parity. `computeIsoShadowWindow` snaps the directional shadow frustum to shadow-map texels so shadows never shimmer while panning or rotating.
   - **Perspective Chase Cam (`K`), Cab View (`P`) & 450 ms `CameraMorph`**: pressing `K` smoothly enters third-person follow Chase Cam; pressing `P` transitions the same WebGL canvas into Perspective Cab View (operator seat, Fork Cam PiP clamped `>= 8 px` above the docked lift gauge via `computeForkCamPipRect`, free-look drag, rack-lift fork laser and tolerance slabs) using a smooth **450 ms** roll-free `CameraMorph` (`evalMorphCamera`, telephoto match at `t = 0` to `CAB_FOV` at `t = 1`; snaps immediately under `prefers-reduced-motion`). Own-truck parts are re-styled by `role` (ghosted hood edges via `faint` material, solid mast/forks/wheels, no own blob shadow).
   - **Daily Shift Ghosts & Co-Op `blackout_2x` Lighting**: `UnifiedWebGLRenderer` renders `DailyGhostVisual` trucks and route trails across Iso, Chase, and Cab views, and `effectiveNightFactor` boosts scene darkness to `>= 0.68` during active Co-Op `blackout_2x` waves (with forklift headlights illuminating the aisles).
   - **WebGL Context Recovery**: `UnifiedWebGLRenderer` handles `webglcontextlost` (`preventDefault()`, pauses rendering) and `webglcontextrestored` (automatically rebuilds the PMREM environment map, floor textures, static geometry batches, and shadow catcher).
2. **Subtle Architectural Shift Lighting, PBR-Lite Materials & 3D FX (`apps/client/src/webgl/{environment,materials,fx3d}.ts`)**:
   - **Shift-Synced Lighting (`environment.ts`)**: `computeShiftLighting(shiftTimeMin, siteId, enabled)` reads `world.shiftTime` (`[0, 480)`) strictly read-only (zero sim/clock mutation) and wraps smoothly across morning → midday → golden shift change → cool twilight with per-site color-temperature harmonization (`den-1`, `slc-2`, `phx-3`, `abq-4`) and a strict `>= 75%` readability floor so Blitz runs stay crisp. Disabling `Shift Lighting` locks crisp midday daylight (`nightFactor = 0`). `createWarehouseEnvMap` synthesizes a procedural 256×128 PMREM studio/warehouse environment map (zero external HDRI assets). `CabBackdrop` adds industrial perimeter walls, a translucent high-bay skylight band, and a gradient sky dome visible only in Cab View so Iso visibility remains unobstructed.
   - **PBR-Lite Materials (`materials.ts`)**: `MaterialSuite` manages `MeshStandardMaterial` finishes (`matte`, `satin`, `metal`, `emissive`, rounded variants, `glass`, and `faint`) while preserving FreightFloor's metre-scale **edge-ink** shader patch and **floor-contact AO**. `createFloorMaterial` pairs real 2048² PCF soft directional shadows with `paintWarehouseFloor`'s color and PBR roughness maps, and `setNightFactor` smoothly boosts emissive lamps, beacons, and chargers during late shifts.
   - **Instanced 3D FX (`fx3d.ts`)**: `Fx3DLayer` renders GPU-instanced `ParticleBatch3D`, `SkidDecalBatch3D`, `HeadlightBatch3D` (floor beam wedges scaling smoothly with `nightFactor` and brightening in dark Floor Trials), and `BeaconGlowBatch3D` (soft halos beneath pulsing amber beacons and active chargers).
3. **Shared Presentation State, Procedural Floor & 2D Overlay (`apps/client/src/render/{presentationState,floorCanvas,overlay2d,particles,liveWhip}.ts`)**:
   - **`PresentationState` (`render/presentationState.ts`)**: owns `SimClock` (steady 1× envelope-slewed render clock), `VehiclePoseResolver` (`render/motion.ts`, rival playback + ~140 ms prediction↔server handover + eased forks), `WheelOdometer` (`render/wheels.ts`, roll distance, Ackermann steer, sprung body pitch), `ParticleSystem` (`render/particles.ts`, bounded `MAX_PARTICLES = 320` / `MAX_SKIDS = 240`, stepped strictly by `dtMs`), `LiveStackWhip` (`render/liveWhip.ts`, inertia-driven live cargo lean), floating callouts, and speech bubbles. Strictly uses injected `nowMs` / `dtMs` (zero `performance.now()` or `world.t` mutation) so handovers between Canvas2D and WebGL are seamless.
   - **Procedural Floor Canvas (`render/floorCanvas.ts`)**: `paintWarehouseFloor(map, siteId)` renders paired top-down **color** and **PBR roughness** canvases (expansion joints, aggregate concrete grain, highway tire streaks, dock/bay/charger hazard hatching, `FREIGHT FLOOR` stencil, baked rack/structure AO, and regional site palettes).
   - **Shared `Overlay2D` (`render/overlay2d.ts`)**: `ProjectFn`- and `nowMs`-parameterized 2D overlay helpers (`drawRivalLabels`, `drawP0Stars`, `drawCalloutStack`, `drawSpeechBubbles`, `drawDockedLiftGauge`, `drawPipFrame`, `drawRackLiftFlash`, `drawEdgeChevron`, plus 2D skid/particle fallback) layered on `canvas.world-overlay` alongside iso map layers (traffic heat, routes, dispatch preview, ghost planner, cone placement, bay fill bars, and Floor Trials `floorFx`/`worldFx`).
4. **Shared Procedural Props & Vehicles (`render/scenery.ts`, `render/trucks.ts`)**:
   - `cargoPrims(order, siteId)` is the single cargo model per regional style (`boxes` / `plants` / `tech` / `artisan`, with P0 and NET variants) on a three-runner pallet base, shared across floor pallets, rack shelves, and carried stacks (`CARRIED_XY`, `CARRIED_Z`).
   - `drawConveyorItem` (`conveyorTotes()`), `drawCharger`, and `drawCone` are shared across Iso and Cab View.
   - Forklifts (`drawVehicle` / `vehicleParts`) render with continuous 360° heading, live mast/fork height (`v.fork`), semantic part `role`s (`wheel`, `hub`, `mast`, `fork`, `backrest`, `guardPost`, `guardRoof`, `body`, `counterweight`, `trim`, `cargo`, …), true-scale axle wheels, Ackermann steering, sprung braking pitch, and `LiveStackWhip` / Trials `cargoLean` stack bend (disabled under `prefers-reduced-motion` or when `Particles & Lean` is off).
   - East shipping-bay semi trucks (`render/trucks.ts`: `rigParts`, `drawDockRig`, `dockTruckFrame`) animate departing → empty → arriving over the sim's 3-minute swap window (`bay.departUntil`), while mirrored west receiving docks (`dir: -1`, `kind: 'receive'`) stay parked and open their rear roll-up doors (`doorPallets`) whenever inbound transfer pallets wait at that dock. Expiring incident / near-miss markers fade over their last 0.5 game-min in every view.
5. **Lean Canvas2D Fallback (`?gfx=2d`, `apps/client/src/renderer.ts`)**:
   - `WarehouseRenderer` (Canvas2D `Painter` primitives: `aaBox`, `oBox`, `cyl`, `wheel`, `footprintShadow`, viewport-culled with zoom LOD) renders the instant first boot frame and remains available as an explicit debug mode (`?gfx=2d` via `resolveGfxOverride`) and automatic emergency fallback when WebGL initialization fails. Because both renderers share the same `PresentationState`, handover incurs zero clock or pose discontinuity.
6. **Procedural Web Audio Soundscape (`apps/client/src/audio/{audioParams,soundscape}.ts`)**:
   - Zero-asset Web Audio synthesizer (`Soundscape`, backed by pure Node-testable curves in `audioParams.ts`) generating speed-mapped electric traction motor hum, hydraulic mast whine, and event cues (ascending C-major pentatonic combo fares, precision stops, rack-lift grades, picks/drops, trailer closers, card completions, and incidents).
   - **Muted by default** (`soundEnabled = false`, `soundVolume = 0.45`, persisted in `localStorage['warehouse.audio.enabled']` and `localStorage['warehouse.audio.volume']`), lazily unlocks `AudioContext` only after a user gesture, auto-suspends when `document.hidden`, and is strictly read-only with respect to simulation timing.

---

## AI Concepts & Client Intro Briefing

When the client loads (`apps/client/src/ui/help.ts`), the **Video-Game Title Screen** (`#help`) opens by default (`shouldShowHelpOnBoot`) over a translucent backdrop so the live 3D warehouse stays visible underneath, featuring a GitHub repository icon link (`.intro-github-link` → `https://github.com/davenportjw/freightfloor`) in its header and a "Powered by Davenporter" pill link (`.intro-powered-link` → `https://davenporter.com`) in its footer. Its landing title stage presents the `FREIGHT FLOOR` emblem, live shard pill, Pick Your Ride 3-class strip (`Counterbalance` · `Reach` · `Speedster`), View (`Iso`/`Chase`/`Cab`) and 🔊 Sound ON/OFF pills, primary **`▶ PLAY`** CTA (`[data-action="close-intro"]`), secondary `★ Floor Trials` link, and a compact 6-Mode Arcade Strip (`ui/modePicker.ts`), while tucking detailed controls & rules into a secondary tab alongside **🧠 How the AI works** (`[data-intro-tab="ai"]`, The AI Inside & Decision Lifecycle) and **✨ What's new** (`[data-intro-tab="whatsnew"]`):
1. **Hybrid Neuro-Symbolic Agent Control**: Separates high-level tactical reasoning (`gemini-3.5-flash-lite` structured JSON decisions for `tactics`, `cards`, and `nlCommand` / `a2uiScreen` routing) from deterministic 10 Hz physics, occupancy reservation, and A* pathfinding (`packages/sim`).
2. **Multi-Agent Strategy Evaluation**: Continuously benchmarks the AI driving styles (sim `Archetype`: `Sprinter`, `Steady`, `Batcher`, `Opportunist`, `Strategist`) alongside `Human` drivers on **Team Standings** (☰ → Team Standings / `B`; data from `stats.board`, ranked by orders/hr per truck) and the `Value Created` chart.
3. **Real-Time Observability & Cost/Security Guardrails**: Exposes every agent's active thought reason, path, and token/latency metrics in the Inspector and History Drawer (`Brain log`), while protecting inference via Model Armor prompt screening, per-player governance cooldowns, and the Firestore daily budget ledger.

A **✨ What's new** tab (also ☰ → Game → What's new, which calls `showHelp(true, 'whatsnew')`) renders the player-facing changelog from `apps/client/src/changelog.ts` (`CHANGELOG`, newest release first, each item citing its source commits; items with `soon: true` show a *Coming soon* chip). A purple **NEW** badge shows on the tab and menu item until the latest release date is stored in `localStorage['warehouse.changelog.seen']`. The changelog is curated by hand: `npm run changelog:draft` lists `feat` / `fix` / `perf` commits not yet cited (infra, cost, SEO, analytics, docs and tooling commits are filtered out) to rewrite in player terms.

---

## Client HUD (v3) Module Layout

The client (`apps/client`, vanilla TypeScript + Three.js WebGL with lean Canvas2D fallback, Vite) has two HUD layouts, **Drive** and **Floor**, chosen by `ui/mode.ts` (`hudMode`, `activeOverlay`), plus an **Arcade vs. Dispatch Drive HUD** preference (`hudStyle: 'arcade' | 'dispatch'`, default `'arcade'`, `localStorage['warehouse.hud.style']`) that keeps the top windshield uncluttered and an opt-in **Arcade Iso Steering** option (`arcadeIsoSteer`, default `false` — classic car steering by default in Fixed-Floor Iso, `localStorage['warehouse.input.arcadeIso']`) for directional `WASD`/arrow steering on isometric floors. See [gameplay.md § 7](gameplay.md#7-client-ui--controls) for the player-facing description. Each HUD region is one module mounted by `main.ts` on a fixed element id (with inbound WebSocket frames routed by `wsRouter.ts` and user session flows handled by `sessionActions.ts`). Modules are re-rendered from `ClientStore` (`state.ts`, backed by `state/{storage,selectors,delta}.ts`) through `KeyedView`, so the DOM only changes when the view model changes. Styling lives in `styles.css` + `styles/{tokens,siteThemes,layout,hudDrive,hudFloor,modals,agentDesigner,wardrobe,coop,heats,modePicker,commander,responsive}.css` with an explicit `@layer` cascade and subtle per-site token accents synced via `body[data-site]`. Interactive buttons use `bindTapClick` (`ui/dom.ts`) with `touch-action: manipulation` so iOS Safari / coarse-pointer touch taps activate cleanly on `pointerup` (with scroll-slop tolerance and synthetic `click` deduplication), `createFocusTrap` (`ui/focusTrap.ts`) skips programmatic initial focus on coarse pointers, and dismissing the `#help` Title Screen auto-keeps the initial contract offer so players are never blocked by two sequential intro modals (`#help` → `#pickSheet`).

| Module | Element | Role |
|---|---|---|
| `ui/runCapsule.ts` | `#run` | Drive: Blitz clock / PPM · points + streak · combo pips · position ▲/▼ |
| `ui/objective.ts` | `#objective`, `#fare`, `#alert`, `#reloc` | Drive: next goal, order-choice strip (uses `ui/fareChoice.ts`), the single alert line (battery / spill / refusals / relocation, newest wins); Floor: relocation pill |
| `ui/contracts.ts` | `#contracts` | Drive: contract rows with segmented progress, replacement offers |
| `ui/dash.ts` | `#dash` | Drive: battery, driving keys legend (WASD / E), boost meter (Shift), Co-Pilot toggle, Drive camera orientation toggle (`R`), key hints (incl. `?` Controls) |
| `ui/contractPick.ts` | `#pickSheet` | Start-of-run contract pick sheet |
| `ui/standings.ts` | `#standingsSheet` | Hold-Tab standings + difficulty vote |
| `ui/runEnd.ts` | `#runEnd` | Results sheet |
| `ui/chat.ts` | `#chat` | Co-Pilot (`agentCommand`) / Floor (`nlCommand`) chat |
| `ui/menu.ts` | `#menuBtn`, `#githubBtn`, `#brandBadge`, `#menu`, `#flyout` | ☰ menu (with `.menu-powered-link` → `https://davenporter.com`), top-left GitHub repository icon link (`#githubBtn`), brand badge (`#brandBadge` with `#davenporterHudLink` → `https://davenporter.com`), and flyouts (Modes, Fleet, Drivers, Value, Network, Layers, Settings) |
| `ui/modePicker.ts` | `#modePickerSlot`, `#flyout` (`modes`) | Unified 6-Mode Picker (Blitz, Daily Shift, Co-Op Waves, Blitz Heats, Floor Trials with live star/platinum counts, Shift Commander) mounted inside `#help` and `☰ → Game → Modes` |
| `ui/wardrobe.ts` | `#wardrobeModal` | Mastery Wardrobe (`U`) displaying server-authoritative milestone unlocks (`GET /api/profile/cosmetics`) across liveries, hats, beacons, and horns (`setCosmetics`) |
| `ui/coopHud.ts` | `#coopHud` | Co-Op Shift Quota Waves progress bar, wave timer, active mutators, and 8-second intermission perk vote (`1`/`2`/`3` → `voteCoopPerk`) |
| `ui/heatLobby.ts` | `#heatLobbyModal`, `#heatTicker` | Synced Blitz Heats room browser / private `?room=XXXX` lobby modal, live in-run P1–P8 position ticker, and post-heat podium card |
| `ui/commanderHud.ts` | `#commanderModal`, `#commanderHud` | Shift Commander 3-truck AI squad setup modal (`startCommanderRun`), live Floor View 3-truck command strip with Quick Tune (`agentDesigner.openForSquadTruck` → `commanderOrder`), and Commander League summary |
| `dailyGhostRecorder.ts` | — | 5 Hz Daily Shift trajectory recorder (`DailyGhostRecorder`) with delta+varint base64url encoding and authoritative WS submission (`submitDailyGhost`) |
| `ui/teamStandings.ts` | `#standFly` | Team Standings flyout (`stats.board`) |
| `ui/floorView.ts` | `#kpis`, `#floorBanner`, `#feed` | Floor: KPI strip, Drive banner (incl. run-over points), event feed merged with client notices |
| `ui/notify.ts` | — | Pure notification routing (event kind × mode → popup / alert / feed / order line / banner / drop); replaces the toast stack |
| `ui/floorOrders.ts` | `#orders`, `#dispatchPop`, `#coneHint`, `#orderNote` | Floor: Floor orders bar (from the server `floorOrders` status), dispatch drawer, cone hint, Floor-order refusal line |
| `ui/inspector.ts` | `#inspector` | Selected-vehicle inspector |
| `ui/hotkeys.ts` | — | Pure key resolver + documented `HOTKEYS` table (kept in sync with gameplay.md § Hotkeys by `test/hotkeys.test.ts`) |
| `ui/rackLiftMinigame.ts` | — | Default-on Rack Height Fork-Lift Minigame controller (`enable_rack_lift_minigame = true`, `ENABLE_RACK_LIFT_MINIGAME`, `welcome.limits.rackLiftMinigame`, opt-out via `0\|false\|off\|no` / `?rackLift=0` / `localStorage['warehouse.feature.rackLift']` / Settings `⚙` toggle, Hold-`E` mast raise + `< 140 ms` quick-tap safety net; `practice` mode when the site doesn't grade; `windows()` = server `rackLiftWindows`; `step(dtMs, …)` always milliseconds) |
| `render/liftGeometry.ts` | — | Single fork / shelf-beam / pallet height contract derived from `RACK_LEVEL_FORK_TARGETS` (metres, `isoZ()` for iso-px). Used by `drawRack`, `vehicleParts`, renderer pallets and Cab View |
| `webgl/unifiedRenderer.ts`, `webgl/{isoCameraMath,environment,materials,fx3d}.ts` | `canvas.world-gl`, `canvas.world-overlay` | **Unified Three.js WebGL Engine**: single WebGL scene powering Regular Play (Fixed Iso, Heading-Up, Perspective Cab View with 450 ms `CameraMorph`) and Floor Trials, with `computeShiftLighting`, procedural PMREM env map, PBR-lite `MaterialSuite` (edge-ink + contact AO), 2048² PCF soft shadows, GPU-instanced `Fx3DLayer`, `Overlay2D`, and `webglcontextlost`/`webglcontextrestored` recovery |
| `render/presentationState.ts`, `render/{floorCanvas,overlay2d,particles,liveWhip}.ts` | — | Shared clock-safe presentation seam (`SimClock`, `VehiclePoseResolver`, `WheelOdometer`, `ParticleSystem`, `LiveStackWhip`), procedural floor color + PBR roughness generator (`paintWarehouseFloor`), and `ProjectFn`-parameterized `Overlay2D` helpers shared by WebGL and Canvas2D |
| `audio/audioParams.ts`, `audio/soundscape.ts` | — | Zero-asset procedural Web Audio synthesizer (traction motor, hydraulic mast, combo/event cues); muted by default (`enabled = false`, `volume = 0.45`), gesture-unlocked, auto-suspended when hidden |
| `fpv/cabRenderer.ts` | — | Compatibility wrapper for legacy standalone first-person Cab View consumers (`fpv/boxSink.ts` `PrimRecorder` + `roleToMaterial` are shared by `UnifiedWebGLRenderer`) |
| `fpv/cabMath.ts`, `fpv/liftTarget.ts` | — | Pure cab math (yaw, eye, head tilt, damping, tank-style touch mapping, rack faces, grade colours) and lift-target resolution. Node-tested in `test/fpv.test.ts` |
| `render/orders.ts` | — | Pure helpers for map overlays: cone-tile validity (mirrors sim `toggleCone`) and dispatch source-zone → rack mapping |
| `render/ghost.ts` | — | Ghost planner path to the highlighted order + `DailyGhostVisual` renderer for Daily Shift `#1` and `My Best` ghost trucks & trails across Iso, Chase, and Cab views |
| `webmcp.ts` | — | In-browser WebMCP registration (`registerWebMcpTools`, `setWebMcpActionBridge`, `WebMcpActionBridge`) exposing 4 read-only tools and 9 validated, bridge-gated interactive gameplay tools when `document.modelContext` (or `navigator.modelContext`) is available |

### Floor Trials (second Vite entry)

`apps/client/trials.html` is a second Vite entry (`build.rollupOptions.input` in `vite.config.ts`), served at `/trials.html` and linked from the intro modal (`.intro-trials-link`) and the ☰ menu (`.menu-trials-link`). The game itself runs **entirely in the browser**, with no WebSocket or site state; the only server calls are the optional shared ghost runs on the lobby. `src/trials/main.ts` builds a solo world from the deterministic sim module `packages/sim/src/trials.ts` (`createTrial`, `stepTrial`, `trialInteract`, `trialGuide`, sharing leaf types in `packages/sim/src/trialTypes.ts`). It steps the sim at a fixed 100 ms (`STEP_MS = 100`) and renders through the same shared `PresentationState`, `UnifiedWebGLRenderer` (with automatic / `?gfx=2d` Canvas2D `WarehouseRenderer` fallback), and `Soundscape` (reading `warehouse.audio.enabled` / `warehouse.audio.volume`, muted by default). Trials-only visuals come in through three `RenderOptions`: `cargoLean` (per-tier stack offsets plus a warning level, consumed by `vehicleParts` / `drawVehicle`; it bends the carried `cargoPrims` stack and adds the leaning shadow), `hiddenOrders` (floor pallets still mid-tumble), and `worldFx` (a world-space pass after the depth-sorted scene). Two further options keep the stage quiet: `minimalChrome` hides vehicle id/battery tags, incident pills and order-numbered pick labels, and `markerFilter` hides incident rings (Trials uses it to hold a strike ring back until the tumble lands). The effects themselves (`StackWhip`, `TrialFx`, `tumblePose`) live in `src/trials/fx.ts` and are tested in `test/trialsFx.test.ts`. A `window.__trials` hook exists on the dev server only, for Playwright visual checks, and is stripped from production builds. Level progress (best stars, platinum medals at `<= 0.85×` par with 0 strikes, and best time) is kept in `localStorage['ff.trials.v1']`. In addition to the 18 Denver Hub levels (`DEN-1`), `packages/sim/src/trialSitePacks.ts` ships 18 regional pack levels across `SLC-2` (Hydroponics Pack), `PHX-3` (Cleanroom Pack), and `ABQ-4` (Kiln Works Pack) for 36 handcrafted levels total, `packages/sim/src/trialShareCode.ts` encodes/validates community custom levels (`ff-t1_<base64url>`) against real map geometry and A* routability, and `GET /api/trials/weekly` serves the featured weekly trial leaderboard. Challenge levels 7–18 (`packages/sim/src/trialChallenges.ts`) use opt-in mechanics from `packages/sim/src/trialMechanics.ts` (dock windows, scripted traffic as a pure function of the level clock, weight / glass sway factors, battery constants); `trialDropTargets(level)` lists every valid drop tile for replay validators. Their client overlays (putaway slots, pallet tags, chargers, dock doors, traffic, Lights Out fog) and HUD copy live in `src/trials/challenges.ts`, drawn from the same `worldFx` pass and tested in `test/trialsChallenges.test.ts`. Player-facing rules are in [gameplay.md § 8](gameplay.md#8-floor-trials). Tests are in `packages/sim/test/trials.test.ts` (an autoplay bot clears levels 1–6), `trials-regression.test.ts` (levels 1–6 replay bit-for-bit) and `trials-challenges.test.ts` (map validity for all 18 levels, unit tests per mechanic, and the guided driver in `test/trialDriver.ts` clearing every challenge level with real physics).

**Ghost runs.** `packages/sim/src/trialGhost.ts` records a run every sim tick (`createGhostRecorder` / `recordGhost`, called after each `stepTrial` and `trialInteract`): position, heading, fork height, stack count and sway, plus event markers: pick, drop and stow (with the pallet count taken from the `state.delivered` tally, not from event text), topple, crash, rack fall and traffic strikes, glass shatter and charger stops. It stores the trajectory, not the inputs, so a ghost draws exactly what its driver saw regardless of float differences between browsers. `encodeGhost` / `decodeGhost` pack it into a versioned, quantized (1/64 tile, 256 heading steps), delta + varint byte stream in base64url: a measured 72.1 s Rush Hour clear is 4,339 chars, about 5.3 KiB per 90 s. `sampleGhost(track, t)` interpolates a pose at any level time. `validateGhostRun` is the shared plausibility check (level and `trialRev(level)` match, 10 Hz sample count equals the reported time, time within [0.4 × par, 600 s], start pose, per-tick travel ≤ `TRIAL_GHOST_MAX_STEP` 1.05 tiles (boost top speed is 0.94), stack ≤ `stackMax`, picks / drops / stows near standstill, each drop within reach of one of the level's bays from `trialDropTargets(level)` whose dock window is open at that moment and each stow within reach of a putaway slot, deliveries (drops + stows) = pallet total with the last one on the last sample, no shatter, strikes (`GHOST_STRIKE_KINDS`: topple, crash, rack fall, traffic) and stars consistent with `starsFor`). The largest genuine Challenge ghost (Rush Hour II, 120 s guided clear) is 7,175 chars. `TrialLevel.rev` (default 1) is the rules revision: bump it when a level change makes old runs incomparable. On the client, `src/trials/ghosts.ts` (`TrialGhosts`) keeps your fastest trajectory per level in `localStorage['ff.trials.ghosts.v1']` (separate from `ff.trials.v1`), submits improvements with the browser's `warehouse_client_id`, fetches `GET /api/trials/:levelId/ghosts?time=<my best>`, and draws up to three ghosts through `RenderOptions.worldFx` (trucks and labels) and the new `RenderOptions.floorFx` (the selected ghost's floor trail, painted before the depth-sorted scene). On Lights Out levels (`visibility`) the trail and trucks are drawn over the fog at 75% opacity, since the ghost is the teaching aid. The lobby side is `apps/lobby/src/trials.ts` (`registerTrialRoutes`, `FirestoreTrialGhostStore`, `InMemoryTrialGhostStore`); the lobby now depends on `@warehouse/sim` for the validator (`Dockerfile.lobby` copies `packages/sim/dist`). Tests: `packages/sim/test/trialGhost.test.ts` (genuine runs from the keyboard drivers in `test/trialDriver.ts`: `drive` for levels 1–6 and boosted runs, `recordGuided` (the challenge-aware `guidedDrive` with an `onStep` recording hook) for levels 7–18), `apps/lobby/test/trials.test.ts`, `apps/client/test/trialsGhosts.test.ts`.

`renderer.ts` draws the cone ghost and your own cones in cone mode, the dispatch preview (source racks, target bay, dashed link), `E ·` action tags, and (when `rackLiftMinigame` is enabled) 3D shelf-elevated rack pallets (`L1 Low`, `L2 Mid`, `L3 High`), 3D forklift fork elevation (`v.fork`), and the world-space vertical Mast Height Slider gauge alongside the forklift mast. It also exposes `follow(vid)` / `panTo(x, y)` for the free Floor camera.

---

## Multi-Compiler AST & Cross-Layer Lineage GraphDB Sidecar (`@warehouse/ast-sidecar`)

To accelerate root-cause localization, cross-package impact analysis, and targeted test selection across agent harnesses (**Google Antigravity**, **Claude Code**, and **OpenAI Codex CLI**), `tools/ast-sidecar` indexes the monorepo into a local, git-ignored **SQLite Labeled Property Graph** (`.ast-graph/ast.db` in `WAL` mode).

### 1. Canonical SCIP Symbol URIs & Pluggable Compiler Adapters
Every symbol node is addressed by a deterministic **Sourcegraph SCIP Symbol URI** (`<scheme> <manager> <package> <version> <descriptor-chain>`) and emitted through the language-agnostic `CompilerAdapter` → `CompilerGraphBatch` contract:
- **TypeScript Semantic Adapter (`ts-adapter.ts`)**: Uses `ts.createProgram` and `ts.TypeChecker` to extract workspace packages, files, classes, methods, functions, interfaces, type aliases, cyclomatic complexity, and cross-package symbol call/reference edges (`CALLS`, `REFERENCES`, `IMPORTS`, `EXTENDS`, `IMPLEMENTS`).
- **Cross-Layer Lineage Detector**: Automatically links:
  - `@warehouse/protocol` Zod contracts (`ZodSchema` nodes, `VALIDATES_SCHEMA` / `EMITS_SCHEMA` edges).
  - Fastify HTTP & WebSocket endpoints in `@warehouse/lobby` and `@warehouse/site` (`RouteEndpoint` nodes, `HANDLES_ROUTE` / `CONNECTS_ENDPOINT` edges).
  - Vitest `describe`/`it`/`test` blocks (`TestSuite` / `TestCase` nodes, `TESTS_SYMBOL` / `TESTS_FILE` edges).
- **Terraform HCL Adapter (`terraform-adapter.ts`)**: Indexes `infra/*.tf` (`resource`, `data`, `variable`, `output`, `locals`), cross-resource references (`REFERENCES_TF_RESOURCE`), and links Cloud Run services to their backing workspace packages (`PROVISIONS_SERVICE`).
- **Python AST Adapter (`python-adapter.ts`)**: Uses Python's stdlib `ast` module (`scip-py`) to index `.py` scripts into the same SQLite LPG store.

### 2. SQLite Labeled Property Graph Schema & Open Exports
- **Storage Engine**: Built on Node's native `node:sqlite` (`DatabaseSync`) with `WAL` mode, `STRICT` relational tables (`files`, `nodes`, `node_labels`, `edges`, `diagnostics`, `sync_runs`, `query_telemetry`), `FTS5` BM25 lexical search (`nodes_fts`), and forward/reverse covering B-Tree adjacency indexes (`idx_edges_forward(src_id, kind, dst_id)`, `idx_edges_reverse(dst_id, kind, src_id)`).
- **Incremental Atomic Sync**: Tracks per-file `mtime_ms` and SHA-256 content hashes (`files.sha256`), cascading deletes and re-inserting only modified files in `<50ms`.
- **Open Graph Export**: Deterministically exports the full property graph to **openCypher** (`.ast-graph/export.cypher`) and **JSONL LPG** (`.ast-graph/snapshot.jsonl`) for external KùzuDB, Neo4j, or Memgraph visualization.

### 3. Multi-Harness Lifecycle & Query Surfaces
- **Antigravity Sidecar Daemon (`daemon.ts`)**: Configured via `~/.gemini/config/sidecars/warehouse-ast-sidecar/sidecar.json`, running a debounced `fs.watch` watcher and serving sub-millisecond graph queries over `http://127.0.0.1:4319`.
- **Portable Stdio MCP Server (`mcp.ts` & `.mcp.json`)**: Speaks JSON-RPC 2.0 over stdio (`ast_symbol`, `ast_blast_radius`, `ast_tests_for`, `ast_lineage`, `ast_shortest_path`, `ast_analyze`, `ast_benchmark`, `ast_sync`) with an embedded `fs.watch` watcher and `<2ms` pre-query lazy `mtime` sync for Claude Code and Codex CLI.
- **Polymorphic Lifecycle Hooks (`hook-handler.ts`)**: Wired to both `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code) for `SessionStart` readiness reporting and `PostToolUse` incremental file re-indexing.
