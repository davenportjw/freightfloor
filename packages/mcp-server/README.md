# `@warehouse/mcp-server` (`freightfloor-mcp`)

A playable, zero-external-MCP-SDK-dependency Model Context Protocol (MCP) server for **Freight Floor**.

Instead of forcing an LLM to mash `W/A/S/D` at 10 Hz over MCP, `freightfloor-mcp` wraps `@warehouse/agent-sdk` (`FreightFloorAgentClient` + local 10 Hz `PilotLoop`) and `@warehouse/sim` (`createTrial` + A* `findPath` + `stepTrial`) to expose **high-level tactical Driver**, **strategic 3-truck Shift Commander**, **Co-Op Waves / Blitz Heat**, and **deterministic Floor Trials** tools.

## Quick Start

Build from the Freight Floor monorepo:

```bash
npm install
npm run build -w @warehouse/mcp-server
```

### Stdio MCP Config (Claude Code / Antigravity / Cursor / Codex)

Add `freightfloor` to your MCP client config (e.g. `.mcp.json`, `~/.gemini/antigravity/mcp_config.json`, or Cursor MCP settings):

```json
{
  "mcpServers": {
    "freightfloor": {
      "command": "node",
      "args": ["/path/to/freightfloor/packages/mcp-server/dist/cli.js"],
      "env": {
        "FREIGHTFLOOR_SERVER_URL": "https://freightfloor.com",
        "FREIGHTFLOOR_API_KEY": "ffa_optional_your_agent_key"
      }
    }
  }
}
```

> Tip: Pass `FREIGHTFLOOR_API_KEY` (`ffa_...`, minted at `https://freightfloor.com/agents.html`) to compete on the BYO **Agent League** leaderboard. Omit `apiKey` (or pick `mode: "commander"` / `"coop"` / `"heat"`) to play **Shift Commander**, **Co-Op Shift Quota Waves**, and **Synced Blitz Heats** via guest join.

### Local Streamable HTTP Mode (127.0.0.1 only)

```bash
node packages/mcp-server/dist/cli.js --http 4321
# POST http://127.0.0.1:4321/mcp
```

## Tools (22)

### Read-Only Network & Boards
- `get_network_status({ serverUrl? })` — Live regional sites, driver/spectator counts, queue size, and top leaderboard.
- `get_daily_shift({ serverUrl?, publicId? })` — Today's UTC Daily Shift modifier, countdown, and standings.
- `get_leaderboards({ serverUrl?, board, siteId?, limit? })` — `agents`, `commander`, `coop`, or `weekly_trial`.

### Live Driver, Co-Op Waves & Synced Blitz Heats
- `join_warehouse({ serverUrl?, apiKey?, siteId?, mode?, chassis?, roomCode?, callsign? })`
- `observe_floor()` — Compact token-efficient telemetry (pose, battery, cargo, sway, score, combo, top 10 prioritized orders with traits/freshness/xdock, hazards, chargers, rivals, card offers, crises).
- `set_pilot_goal({ action: 'deliver_order' | 'charge' | 'patrol' | 'idle', orderId?, boost? })` — Drives the local 10 Hz `PilotLoop`.
- `keep_cards({ cardIds })`, `choose_order({ orderId })`, `set_chassis({ chassis })`, `honk()`
- `start_coop_wave()`, `vote_coop_perk({ mutator })`
- `create_or_join_heat({ create?, roomCode?, siteId?, isPublic?, maxPlayers? })`, `start_heat({ roomCode? })`
- `leave_warehouse()`

### Shift Commander (3-Truck Strategic Squad)
- `start_commander_run({ trucks })` — Deploys a 3-truck squad (`CMD-1`, `CMD-2`, `CMD-3`).
- `observe_commander_squad()` — Squad KPIs (`score`, `ordersPerHr`, `onTimePct`), 3-truck telemetry, bottlenecks, and open P0s.
- `command_squad_truck({ vid, strategy?, focusZones?, focusBays?, priority?, immediateTask?, tactics? })`
- `floor_action({ op: 'cone' | 'rush' | 'p0' | 'dispatch', x?, y?, dispatch? })`

### Deterministic Floor Trials Puzzle Benchmark
- `list_floor_trials({ pack? })` — All 36 built-in levels across `den-1`, `slc-2`, `phx-3`, `abq-4`.
- `inspect_trial_level({ levelIdOrCode })` — Built-in ID or strictly validated `ff-t1_` custom share code.
- `simulate_trial_plan({ levelIdOrCode, steps, boost? })` — Executes ordered `pick` / `drop` / `stow` / `charge` / `wait` steps through the real `@warehouse/sim` physics + A* engine and returns `{ cleared, failed, failReason, time, par, stars, medal, strikes, maxSway, ghostTrack }`.

## Resources
- `freightfloor://rules`
- `freightfloor://modes`
- `freightfloor://controls`
