# AI Agents & Gemini Brain Service (`@warehouse/site` & `@warehouse/sim`)

## Overview

Every AI vehicle in the Warehouse distribution network is controlled primarily by tick-batched **Gemini Decision 2** (`gemini-decision-2`, `$0.10 / 1M` input, `$0` output tokens via Google Cloud Vertex AI `POST /v1beta1/projects/<project>/locations/global/decisions` using native ADC), with **Gemini 3.5 Flash-Lite** (`gemini-3.5-flash-lite`, `$0.30 / 1M` input, `$2.50 / 1M` output on Vertex AI ADC) handling free-text parsing (`nlCommand`, `agentCommand`) and hot-standby failover. Allowed generative models exported in `ALLOWED_GEMINI_MODELS` are `'gemini-3.8-flash'`, `'gemini-3.5-flash-lite'`, and `'gemini-4-argon'`.

### Brain Execution Variants (`BRAIN_VARIANT`) & Daily ADC Cutover Monitor

`@warehouse/site` supports four selectable brain execution variants (`BRAIN_VARIANTS` in `@warehouse/protocol`, configured via `BRAIN_VARIANT`, defaulting to `'auto'`):

- **`decisions-batch` (Primary Default on Google Cloud Vertex AI ADC)**: Coalesces all ready fleet `DecisionRequest`s on a tick into **one single forward pass** on `gemini-decision-2` (`$0.10 / 1M` input, `0` output tokens on `aiplatform.googleapis.com` `location=global`, zero API key required) with intra-batch probability de-confliction, calibrated `confidence` (`0..1`), and `DecisionsDispatchersCallClient` for Dispatcher's Call.
- **`vertex-flash` (Fallback when Vertex Decisions ADC is disabled/unavailable without an API key)**: Per-agent Vertex AI `generateContent` (`gemini-3.5-flash-lite` via ADC) with static per-archetype `PERSONA_SYSTEM_INSTRUCTIONS` prefix caching and enriched floor context.
- **`decisions` (`gemini-decision-2` · Single-Agent)**: Evaluates closed-set `choice`, `noul`, and linear `score` rubric questions per agent.
- **`hybrid` (`gemini-decision-2` Chooser + Vertex Planner)**: Runs tick-batched `gemini-decision-2` for fast `hazard`, `contract`, and `cards` choices, and escalates to Vertex AI (`gemini-3.5-flash-lite`) for strategic `tactics` retuning and low-confidence dilemmas (`confidence < 0.45`).
- **Boot & 24-Hour Vertex AI ADC Health Check (`probeDecisionsAdcSupport` / `startDailyDecisionsAdcMonitor` / `npm run brain:check-adc -w @warehouse/site`)**: At shard boot and every 24 hours, `@warehouse/site` verifies native Google Cloud Vertex AI ADC connectivity for `gemini-decision-2` (`POST /v1beta1/projects/<project>/locations/global/decisions`), defaulting `SdkDecisionsApiTransport` to `adc-vertex` without requiring an API key (retaining optional `GEMINI_DECISIONS_API_KEY` / `GEMINI_API_KEY` fallback only if Vertex ADC is unavailable).

- **10 Hz Non-Blocking Execution**: The 10 Hz deterministic simulation loop (`packages/sim`) never blocks on network I/O. Instead, `packages/sim` emits `DecisionRequest` events ahead of time, and deterministic pathfinding (`A*`, reservation tables, steering) drives the vehicle between decisions.
- **Asynchronous Validation (`applyDecision`)**: When the Vertex AI response arrives, the site server passes it into `applyDecision(world, reqId, decision, meta)`. The simulation validates that the request has not expired (`deadline`) and that the chosen option is still legal in the current world state.
- **Strict No-Mock Policy**: There is **no rule-based fallback** when a Gemini call fails or when the daily budget is exhausted.

---

## 1. Vertex AI Configuration

Brain requests use the official `@google/genai` SDK configured for Vertex AI with ADC:

```ts
const ai = new GoogleGenAI({
  vertexai: true,
  project: 'davenporter-freightfloor',
  location: 'global',
});

const res = await ai.models.generateContent({
  model: env.GEMINI_MODEL, // 'gemini-3.5-flash-lite'
  contents: [{ role: 'user', parts: [{ text: renderRequest(req) }] }],
  config: {
    responseMimeType: 'application/json',
    responseSchema: GEMINI_RESPONSE_SCHEMAS[req.kind], // lean: descriptions are billed as prompt tokens
    temperature: 0.2,
    maxOutputTokens: 80, // decisions are ~20-35 tokens; reason/note <= 40 chars
    thinkingConfig: { thinkingBudget: 0 },
  },
});
```

- **Isolation from Player Text**: Agent brain prompts are constructed strictly from simulation numbers and enums (order IDs, distances, slack times, district codes, congestion counts, and opaque player IDs like `P7`). Player display names and chat/order strings are **never** interpolated into agent brain contexts (`assertNoUntrustedText` verifies this invariant in automated tests).

---

## 2. The Four Decision Kinds

| Decision Kind | Emitted When | Options Computed by Sim | Validated JSON Reply Schema |
|---|---|---|---|
| `contract` | Agent is ~6 tiles from its current drop-off, or idle without a task | Top 4 open orders with distance, slack time, point value, district, current claimant count, aisle congestion, and cross-site `transfer` flag | `{ orderIds: string[] }` (factual summary synthesized in `parseAndMapDecision`) |
| `hazard` | A floor spill or obstacle is within 3 tiles of the agent's planned path | `reroute` (omitted when `detourLen === null`), `wait`, or `clean`, each annotated with detour tile length, remaining spill duration, and cleanup bonus | `{ choice: 'reroute' \| 'wait' \| 'clean' }` |
| `tactics` | Every game-hour and at shift change | Agent's own delivery metrics, shift standings, battery level, and current tactical parameters | Bounded `{ speed: number, buffer: number, respect: number, chargeAt: number, batch: number }` |
| `cards` | At each shift deal | Three dealt skill cards with their modifiers and trade-offs | `{ keep: string[] }` |

Every applied decision is recorded in the **Decision Journal** (`journal` collection in Firestore with 7-day TTL and in-memory ring buffer for `/api/journal`), capturing `model`, `kind`, `agentId`, `latencyMs`, `promptTokens`, `outputTokens`, and sanitized `reason` (capped at 120 chars). Clicking any AI vehicle in the client HUD inspector displays its persona, last decision reason, and latency.

---

## 3. Personas & Context Caching

Each AI agent is assigned one of the 5 warehouse `ARCHETYPES` (`packages/sim/src/engine.ts`), which pairs distinct 10 Hz engine physics with its own Gemini persona prompt on the Strategy Board:

| Persona (`Archetype`) | Speed | Safety Buffer | Respect | Charge At | Batch | Poach / Preempt P0 | Tactical Focus & Gemini Prompt |
|---|---|---|---|---|---|---|---|
| **Sprinter** | `1.3` | `1` tile | `0.35` | `12%` | `1` | Preempts P0 (`flatPath: true`) | Prioritizes short-slack urgent contracts, cuts through picking aisles, and pushes battery down to `12%`. |
| **Steady** | `0.9` | `3` tiles | `1.0` | `30%` | `1` | Respects all claims | Wide 3-tile collision buffer, respects every soft claim, charges early at `30%`, and finishes current work before P0. |
| **Batcher** | `1.0` | `2` tiles | `0.9` | `22%` | `2` | Standard | Pairs 2-pallet fork batching (`batch: 2`) bound for the same shipping bay or cross-site transfer dock. |
| **Opportunist** | `1.1` | `2` tiles | `0.7` | `20%` | `1` | `poach: true`, Preempts P0 | Grabs the highest-value contract even if another agent already holds a soft claim on it. |
| **Strategist** | `1.0` | `2` tiles | `0.9` | `22%` | `1` | `tunable: true` | Retunes its own tactical parameters (`speed`, `buffer`, `respect`, `chargeAt`, `batch`) via Gemini at shift boundaries and every game-hour. |

Because the system instructions, warehouse rules, and persona strategy rubrics (`PERSONA_RUBRICS`) are static across calls for a given archetype, `apps/site` uses compact per-archetype system instructions (`PERSONA_SYSTEM_INSTRUCTIONS[req.persona]`, omitting `agentId` from `systemInstruction`) and pipe-delimited top-4 pre-scored candidates (`thinkingBudget: 0`, `maxOutputTokens: 80`, reason-less response schemas with factual summaries synthesized in `parseAndMapDecision`) enriched with `bayFill`, `combo`, `activeGoals`, and `rivalTarget`.

---

## 4. Game Engine (10 Hz) vs. Gemini (`gemini-3.5-flash-lite`) Division

Work is strictly partitioned between the deterministic 10 Hz simulation loop (`@warehouse/sim`) and asynchronous Vertex AI calls (`@warehouse/site`):

- **Game Engine (`@warehouse/sim` · 10 Hz Local)**:
  - Binary-heap `A*` pathfinding (`findPath`) factoring one-way lane arrows, player cones, spills, and aisle traffic heat.
  - Forward 1–3 tile occupancy reservations (`buildOccupancy`), steering, and collision avoidance.
  - Deterministic pre-scoring (`scoreOrder` / `scoreOrdersFor`) to rank open orders into the top-4 candidates before prompting Gemini.
  - Immediate P0 alert preemption (`preemptForP0`) and automatic charger routing (`goCharge`) whenever `battery < chargeAt` (skipping the LLM call).
- **Gemini (`gemini-3.5-flash-lite` · Async Background)**:
  - Asynchronous contract dispatch pre-fetched when idle or `≤6` tiles before completing the current bay drop-off.
  - Hazard decisions (`reroute`, `wait`, or `clean`) when a spill is within 3 tiles of the planned path.
  - Shift skill card selection (`cards`) and `Strategist` hourly/shift parameter retuning (`tactics`).
  - Free-text floor commands (`nlCommand`) and Co-Pilot directives (`agentCommand`), guarded by the 7-layer Model Armor pipeline and `FacilityGovernor` bounds.

### Three Forklift Dispatch Modes

| Mode | LLM Usage | Dispatch & Fallback Behavior |
|---|---|---|
| **🤖 AI Fleet (`F-01`..`F-20`)** | **Gemini Dispatch (No Fallback)** | Gemini selects contracts, spill response, shift cards, and `Strategist` tactics. If a call fails, the truck holds and surfaces `brainError` (3s backoff) — zero silent mock fallbacks. |
| **🕹️ Player Manual (`DRV` / Take Wheel)** | **100% Game Engine (0 LLM Calls)** | WASD/Arrows driving (`stepHuman`). Contract offers (`Q`) are ranked deterministically by `scoreOrdersFor` (auto-picks Co-Pilot top choice after 5s). Pending LLM calls are stripped on takeover. |
| **🧭 Player Co-Pilot (Autopilot ON)** | **Gemini + 1s Engine Fallback** | Gemini parses free-text directives (Model Armor) and dispatches like an AI truck. If Gemini takes `≥1.0s` while idle or at a spill, the engine auto-dispatches the top-scored order or reroutes so the player's truck never stalls. |

---

## 5. Priority Queue & Concurrency Control

Each site server (`AgentBrainScheduler`) manages an asynchronous brain request queue with:
- **Max Concurrency**: Up to **4–8 calls in flight** simultaneously per site shard (` hazard > contract > cards > tactics`).
- **Strict Priority Ordering**:
  1. `hazard` (highest priority — immediate path safety within 3 tiles)
  2. `contract` (keeps forklifts moving seamlessly before drop completion)
  3. `cards` (shift boundary card selection)
  4. `tactics` (hourly parameter tuning)
- **Bounded Retries**: Transient Vertex AI errors are retried with jittered exponential backoff for at most **2 attempts** (`maxAttempts = 2`).

---

## 6. Global $3/Day Firestore Budget Ledger

To enforce a strict cost ceiling across all running shards:
- **Shared Daily Cap**: All sites share a single global agent brain budget of **$3/day** (`AGENT_DAILY_BUDGET_USD = 3`) tracked in Firestore at `budget/{yyyy-mm-dd}`, with a **30 RPM** standby ceiling (`BRAIN_STANDBY_MAX_RPM = 30`) during unbatched Vertex generative failover.
- **Dedicated Typed-Order Slice**: Natural-language player commands (`nlCommand`) draw from an isolated **$1.50/day** cap (`NL_COMMAND_DAILY_BUDGET_USD = 1.5`) on the global ledger so that an attacker spamming `nlCommand` can never starve the warehouse AI agents' operational brain budget.
- **Buffered Ledger Increments**: Each site accumulates spend in memory and flushes it every 10 s to `budget/{yyyy-mm-dd}` with `FieldValue.increment`, pricing measured `usageMetadata` token counts at the Vertex list price for Gemini 3.5 Flash-Lite (`$0.30 / 1M` input, `$2.50 / 1M` output; `GEMINI_FLASH_LITE_PRICE_PER_M_TOKENS`, overridable via `GEMINI_PRICE_INPUT_PER_M` / `GEMINI_PRICE_OUTPUT_PER_M`). The pre-2026-11-02 rates (`$0.075` / `$0.30`) under-counted real spend about 5x.
- **Overflow Site Scaling**:
  - `den-1` runs 20 agents (`IDLE_POLICY=break`).
  - Overflow sites (`slc-2`, `phx-3`, `abq-4`) run 12 agents and enter `break` when empty, dropping their Gemini token burn to zero.

---

## 7. Strict Failure Semantics (Zero Silent Fallbacks)

When a Gemini brain call fails after retry (or when a budget reservation on `budget/{yyyy-mm-dd}` is refused):
1. **No Synthetic Decisions**: The server **never** synthesizes a default, random, or rule-based decision.
2. **Finish Committed Leg & Hold**: The agent finishes the movement leg it already committed to, then holds position and enters `brainError` state.
3. **Visible Telemetry**:
   - The vehicle displays a red **"brain error"** badge on the PixiJS stage.
   - If the daily cap is reached, agents hold with the explicit error `"daily brain budget reached"`.
   - The error is surfaced in the vehicle inspector, the site event log, and the HUD `brainHealth` pill (`ok: false`, `errors1m`, `budgetLeftUsd`).
   - If Vertex AI experiences an outage, the AI fleet visibly stalls until service recovers.

---

## 8. External Agent Play: Playable MCP Server (`@warehouse/mcp-server`) & Interactive WebMCP

In addition to the server-side Gemini AI fleet, external LLM coding agents (Claude Code, Antigravity, Cursor, Codex, and custom MCP hosts) and in-browser agents can play Freight Floor directly through two complementary surfaces.

### 8.1 Playable Zero-Dep MCP Server (`@warehouse/mcp-server` / `freightfloor-mcp`)

`packages/mcp-server` implements a zero-external-SDK JSON-RPC 2.0 MCP server (Node 22 ESM + Zod, matching `tools/ast-sidecar/src/mcp.ts`) that runs locally over **stdio** (newline-delimited JSON on `stdin`/`stdout`, with all logs strictly on `stderr`) or optional Streamable HTTP (`--http <port>`, `POST /mcp`, bound strictly to `127.0.0.1`). It supports `initialize` (`2025-03-26` / `2024-11-05` compat), `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read` (`freightfloor://rules`, `freightfloor://modes`, `freightfloor://controls`), and disconnects any live WebSocket session cleanly on `SIGINT`/`SIGTERM`/`stdin` close.

Rather than forcing an LLM to press directional keys at 10 Hz over MCP, `packages/mcp-server` wraps `@warehouse/agent-sdk` (`FreightFloorAgentClient`, supporting both `ffa_...` BYO Agent keys via `POST /api/agents/join` and lobby guest joins via `POST /api/join`) plus the local 10 Hz `PilotLoop` for autonomous steering, fork lifts, charging, and collision avoidance, exposing high-level tactical and strategic tools:

| Category | Tools | Purpose |
|---|---|---|
| **Network & Leaderboards** (read-only) | `get_network_status`, `get_daily_shift`, `get_leaderboards` (`agents \| commander \| coop \| weekly_trial`) | Inspect live shard state, daily modifier, and cross-site leaderboards without joining a floor. |
| **Live Driver, Co-Op & Heats** | `join_warehouse`, `observe_floor`, `set_pilot_goal` (`deliver_order \| charge \| patrol \| idle`), `keep_cards`, `choose_order`, `set_chassis`, `honk`, `start_coop_wave`, `vote_coop_perk`, `create_or_join_heat`, `start_heat`, `leave_warehouse` | Drive live shifts, Co-Op Quota Waves, and Synced Blitz Heats while `PilotLoop` executes smooth 10 Hz movement toward the agent's chosen goal. `observe_floor` returns compact telemetry (pose, battery, cargo, sway, score, combo, `activeCrisis`, `coopWave`, `heatRoom`, `commanderSquad`, prioritized orders with `trait`/`freshness`/`xdock`, hazards, chargers, rivals, and open card offers). |
| **Shift Commander (3-Truck Squad)** | `start_commander_run`, `observe_commander_squad`, `command_squad_truck`, `floor_action` (`cone \| rush \| p0 \| dispatch`) | Launch and command a 5-minute 3-truck autonomous AI squad from Floor view with live squad telemetry, directive updates, and Floor actions. |
| **Deterministic Floor Trials** | `list_floor_trials`, `inspect_trial_level`, `simulate_trial_plan` | Browse all 36 regional Floor Trials (`DEN-1`, `SLC-2`, `PHX-3`, `ABQ-4`), decode/validate `ff-t1_` custom share codes, and run ordered high-level plans (`pick`, `drop`, `stow`, `charge`, `wait`) through the real deterministic `@warehouse/sim` `createTrial` + A* steering + `stepTrial` physics engine (zero mocks) for real clear time, stars, Platinum medals, strikes, sway, and ghost tracks. |

> Note: `freightfloor-mcp` runs locally via stdio or `127.0.0.1` HTTP; no remote hosted OAuth MCP endpoint is exposed on `warehouse-lobby`.

### 8.2 Interactive In-Browser WebMCP (`apps/client/src/webmcp.ts`)

When a browser exposes `document.modelContext` (or falls back to `navigator.modelContext`), `apps/client/src/webmcp.ts` registers 13 WebMCP tools with `AbortController` teardown (`registerWebMcpTools(bridge?)`, backwards-compatible with 0 args and late-attachable via `setWebMcpActionBridge(bridge)`):

- **Read-Only Tools (`readOnlyHint: true`)**:
  - `get_warehouse_network`: live shard directory, drivers, spectators, capacity, shipped counts, top-10 leaderboard, and queue size.
  - `get_daily_shift_leaderboard`: UTC Daily Shift number, modifier, reset timestamp, entry count, and ranked scores.
  - `get_how_to_play`: full rules summary covering all 6 modes, 3 forklift classes, Chase Cam / Cab View, Rack Lift default ON, Mastery Wardrobe, controls, and sites.
  - `get_live_session_state`: compact snapshot of the active browser session from `WebMcpActionBridge.getSessionState()`, or honestly `{ connected: false }` when no bridge is attached.
- **Interactive Gameplay Tools (`readOnlyHint: false`)**:
  - `switch_game_mode` (`{ mode }`), `choose_order` (`{ orderId }`), `toggle_copilot` (`{ enabled? }`), `set_chassis` (`{ chassis }`), `start_coop_wave` (`{}`), `vote_coop_perk` (`{ mutator }`), `start_commander_run` (`{ trucks }` — validated 3-truck `CommanderTruckSpec[]`), `command_squad_truck` (`{ vid, directive }` — validated `AgentDirective`), and `honk` (`{}`).
- **Strict Validation & Zero Fabrication**: Every interactive tool validates arguments against `@warehouse/protocol` Zod schemas and checks both bridge attachment and `session.connected === true` before delegating to `WebMcpActionBridge`. Invalid inputs, unattached bridges, disconnected sessions, or bridge refusals always return an explicit `isError: true` error result (`{ ok: false, error }`) and never fabricate success.

### 8.3 Standalone `@warehouse/agent-sdk` Tarball (`/sdk/agent-sdk.tgz`)

Building `@warehouse/agent-sdk` runs `packages/agent-sdk/scripts/pack-standalone.mjs`, which bundles compiled `@warehouse/protocol` alongside `@warehouse/agent-sdk` and rewritten starter scripts (`examples/heuristic-driver.ts`, `examples/llm-driver.ts`) into `packages/agent-sdk/dist/agent-sdk.tgz`. `@warehouse/client`'s Vite build copies it to `apps/client/dist/sdk/agent-sdk.tgz`, so `warehouse-lobby` serves it directly at `https://freightfloor.com/sdk/agent-sdk.tgz` for clone-free installation (`npm install https://freightfloor.com/sdk/agent-sdk.tgz`, documented on `/agents.html` and `/.well-known/agent-skills/freightfloor/SKILL.md`).
