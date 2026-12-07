# Gameplay, Expansion & Multiplayer Governance

## 1. Core Warehouse Mechanics & Scoring

Players and AI agents operate forklifts across a live warehouse floor organized into storage districts, inbound west docks, outbound shipping bays, east cross-site transfer bays (`→ network`), and charging stations.

### Pickup & Drop Reach (`1.6` Tiles) & Rack Height Fork-Lift Minigame
- Every vehicle has an interaction reach of **1.6 tiles** (`INTERACT_REACH = 1.6`, plus any card reach perk) from its center to the target pickup rack, dock pallet, or shipping bay.
- When a human driver is within `1.6` tiles of a valid pickup or drop target, the HUD highlights the guide ring (`inRange = true`) and pressing `E` (sending `{ type: 'interact' }`) picks up or stows the pallet.
- **Rack Height Fork-Lift Minigame (`rackLiftMinigame`, default `true`)**:
  - Enabled by default (`enable_rack_lift_minigame = true` in Terraform, `ENABLE_RACK_LIFT_MINIGAME` / `FEATURE_RACK_LIFT_MINIGAME` on `@warehouse/site` defaulting ON unless `0|false|off|no`, advertised in `welcome.limits.rackLiftMinigame`) with per-browser overrides via `?rackLift=1|0` URL query param, `localStorage['warehouse.feature.rackLift']`, and the **☰ → Settings (`⚙`)** flyout toggle. When disabled (or on a `< 140 ms` quick tap), pressing `E` uses the classic instant single-tap pickup/stow.
  - **Practice when the site doesn't grade**: if the site has the minigame off (`limits.rackLiftMinigame = false`, the server kill switch ignores `forkHeight`) but you turned Lift Mode on locally (or are in Cab View), lifts are ungraded practice. Flashes read `PRACTICE · …` with no `$` amount, and the Settings toggle shows `(practice)`.
  - **One geometry contract**: shelf beam, pallet and fork heights are all derived from `RACK_LEVEL_FORK_TARGETS` (`apps/client/src/render/liftGeometry.ts`), so a forkHeight graded as a dead-centre Perfect always draws the blades inside the pallet pocket, in both iso and Cab View. Gauges draw the server's exact windows (`rackLiftWindows`, the same function `evaluateRackLift` grades with, including district and card multipliers).
  - **Option A Hold-to-Raise & Release-to-Grab**: Rack slots spawn on 3 shelf elevations (`RACK_LEVEL_FORK_TARGETS`: `L1 Low = 0.14`, `L2 Mid = 0.54`, `L3 High = 0.92`). When within reach of a rack pickup or putaway stow slot (`L2`/`L3`), holding `E` raises the 3D forklift forks (`v.fork`) and displays a world-space vertical **Mast Height Slider** gauge beside the forklift; releasing `E` sends `{ type: 'interact', forkHeight }` to grab or stow at that elevation.
  - **Quick-Tap `< 140 ms` Safety Net**: A quick tap (`< 140 ms`, `QUICK_TAP_THRESHOLD_MS`) on `E` at any shelf level (and any dock / shipping bay interaction) bypasses the slider and sends a plain `{ type: 'interact' }`: one press, standard pickup/stow, no bonus, no penalty. Only a deliberate hold plays the graded lift.
  - **Perfect Lift (`perfect_lift`)**: Releasing `E` inside the green shelf sweet spot (`evaluateRackLift`: `±0.085` × `forkLiftMul` (the **Crazy Stop** perk, up to `1.5×`) × district (`1.2×` fast, `0.9×` hazmat)) awards a flat **`+$5`** (`+$8` in a hazmat district) straight to your points (`addPts`; it is not added to the pallet's value, so the fare rating and combo never multiply it) and a **`0.6` game-min exit surge: `1.2×` top speed and `1.35×` acceleration** (`liftBoostUntil`). Releasing within `±0.185` (same multipliers) is a clean lift with no bonus.
  - **Slide & Snatch (`slide_snatch`)**: Combining an armed **Crazy Stop** (`precision_stop`) with a **Perfect Lift** triggers a **Slide & Snatch** combo worth **`+$10` total** (`+$5` over `perfect_lift`; `+$13` in a hazmat district).
  - **Forgiving Rack Scrape (`rack_scrape`)**: Releasing `E` outside the shelf target band on `L2`/`L3` still loads or stows the pallet (never fails the pickup), deducts **`-$2`** from your points (`-$4` in a hazmat district; clamped at `0` by `addPts`; the pallet's value is untouched), and applies a brief **`0.45` game-min (`0.55×` top speed) wobble** (`liftScrapeUntil`).

### Vehicle Collisions, Occupancy, Speed Boost & Pallet Drop
- **Vehicle-to-Vehicle Collisions & Occupancy**: Dedicated player vehicles (`DRV-*`) and human-taken AI vehicles register in floor occupancy (`buildOccupancy`) and space reservations (`res`) so AI agents and other human drivers see and yield to them. Driving into any AI or player vehicle stops movement immediately (`speedNow = 0`) and allows reversing or steering away cleanly after contact. Above `COLLISION_SPEED = 1.65` tiles/min (or while at boost risk) the contact is a crash (`incident`):
  - **Rammer** (the vehicle that drove into the other): `CRASH_STUN_MIN = 4` game-min stun, an incident (`runIncidents`, `INCIDENT_PENALTY`), streak and combo reset, a possible pallet drop, and a lost **Clean Shift**.
  - **Victim**: only a short `VICTIM_STUN_MIN = 1` game-min stun — no incident, no penalty, no combo/streak reset, no pallet drop and no Clean Shift failure — **unless it was also driving faster than `COLLISION_SPEED` toward the rammer**, in which case both vehicles take the full crash. The `incident` event carries `vid` (rammer), `victim` and `victimAtFault`. Player vehicles also skid if driving over floor spills at `|speedNow| > 1.2`.
- **Speed Boost**: Holding **`Shift`** or **`Space`** (or pressing and holding the **Boost** meter in the bottom dash) engages **Speed Boost** (`BOOST_SPEED_MUL = 2.2`, `+120%` top speed and faster acceleration while battery `> 0%`).
- **High-Speed Collision Risk**: A crash with another vehicle (`incident`) while boosting **drops all carried pallets** (`v.cargo`); a non-boost crash has a 50% chance to drop one pallet. Colliding with a rack, wall or safety cone while boosting (`inp.boost` or `|speedNow| > 4.35 × difficulty speed` tiles/min, `dropPalletOnCollision`) also drops all carried pallets. Dropped pallets go back onto the warehouse floor at the vehicle's current tile (`state = 'open'`, `claimant = null`, `slot` updated to `(tile.x, tile.y)` at floor level `0`). The crash also lowers the forks, increments `day.damaged`, stuns the vehicle, and emits an `incident` event so the dropped pallet can be re-picked by you or any other driver/AI agent.
- **Points never go negative**: every penalty and award (collision and incident penalties, skids, scrapes, High Roller, fares, card payouts) goes through one helper, `addPts`, which clamps both `sPts` and `runPts` at `0` for humans and AI alike.

### Order Scoring & Value Series
- **Standard Orders**: Award base contract points upon delivery to the designated outbound bay before the order's due time. Early deliveries earn slack bonuses; late deliveries incur penalties.
- **P0 Critical Orders**: High-priority urgent contracts with tight deadlines and elevated point rewards.
- **Inbound Receiving & Putaway (West Docks)**: An inbound trailer drops a pallet at a free west dock about every **18 game-min** (`INBOUND_INTERVAL_MIN = 18`, divided by fleet size ÷ base AI fleet once the floor grows; 1 game-min ≈ 1 real second). Each inbound pallet is a putaway order: pick it at the dock and **stow it at its assigned rack slot** (press `E` within reach of the rack's access tile) for **8 pts** base (`PUTAWAY_VALUE = 8`), rated and comboed like any fare. Due time is 150 game-min × difficulty. Racks hold no inventory counts; they stay infinite sources for outbound picks, and a slot reserved as a pending putaway destination is never used for a new outbound pick.
  - **Cross-Dock Bonus**: For **45 game-min** after arrival (`XDOCK_WINDOW_MIN = 45`), a **human driver** may instead run the pallet straight to its listed outbound bay for **value + 10** (`XDOCK_BONUS = 10`, `xdock` event). After the window closes the bay refuses it ("Cross-dock window closed") and it must be stowed. AI agents never cross-dock and leave a fresh inbound pallet alone for its first **15 game-min** (`XDOCK_AI_HOLD_MIN = 15`), so humans get first shot at the bonus.
  - **Network Transfers**: Pallets arriving from sibling sites (`den-1`, `slc-2`, `phx-3`, `abq-4`) land at a west dock as putaway orders worth **8 + 5 = 13 pts**, with the same cross-dock option.
- **Returns & QA Containment Bay (`RET`)**: An interior drop bench at `(x: 10..12, y: 32, dropX: 11)` inside the **Returns & QA** zone (`x: 9..17, y: 31..35`). Routing Hazmat (Zone Z) or inspection pallets to `RET` awards a **+6 point containment bonus** upon delivery and auto-clears the QA inspection batch when full (`8/8`) without trailer departure downtime.
- **Shift vs. Lifetime Points**:
  - **Shift points** are tracked on the active site shard (`valueSeries` chart, shift leaderboard, and site Hall of Fame at shift end).
  - **Shift rollover banks only the delta**: `onShiftEnd` adds `sPts − bankedPts` to `bank`. A human whose Blitz run is still live keeps their `sPts` (the run is not over) and `bankedPts` is set to it, so the next rollover doesn't bank it twice. Everyone else is zeroed. The value series samples `bank + sPts − bankedPts`, so it doesn't jump at rollover. A new run (`startDriverRun`) resets `bankedPts` to `0`.
  - **Dispatch values are capped**: Floor Dispatch (`dispatchOrderRoute`) can't mint extra points. An urgent reroute is capped at `ORDER_VALUE = 10`, a P0 reroute at `P0_ORDER_VALUE = 40` and a spawned order at its class's standard value.
  - **Lifetime points** and delivery totals are persisted in Firestore under `players/{clientId}` and follow the player across site transfers.

### 3-Minute Blitz Mode vs. Free Range Mode, Fast Charging & Limp Mode
- **Auto-Assigned Callsigns & Per-Browser Identity**: Every new browser is automatically assigned a unique, non-overlapping `Adjective-Noun-NN` callsign by the lobby server (`generateDriverCallsign`, e.g. `Turbo-Badger-42`, `Cosmic-Forklift-11`) rather than choosing arbitrary freeform handles or browsing/assuming other players' names. The Intro modal displays the assigned callsign badge (`#introAssignedCallsign`) with no callsign autocomplete or lookup dropdown. Players can copy their secret **resume code** (`wr1_…`, returned by the lobby as `resumeToken`) from the Drivers HUD panel and paste it on another browser to restore their callsign and lifetime score. Callsigns are public and `clientId`s are private (the leaderboard shows only an opaque `publicId`), so neither resumes across browsers; a bare callsign only works from the same browser that already owns it.
- **Two Personal Run Modes (`runMode`)**:
  - **⏱️ 3-Minute Blitz (`'blitz'`, default)**: A personal 3-real-minute (`BLITZ_DURATION_MIN = 180` game-min at 10 Hz) high-score run whose clock only starts when you actually drive — your first steering or interact (`E`) input, or engaging Co-Pilot (`startBlitzClock`). **Keeping your opening cards does not start the clock** (drive-first), and idle time on the intro never burns run time; `runGraceUntil` / `RUN_CARD_GRACE_MIN = 15` is informational only. Once your Blitz clock starts, the 60s idle eviction is suppressed while the countdown is active so your run always completes at `00:00`. If a run ends while the intro is open, the `#runEnd` modal waits until the intro closes. Your personal timer and stats (`runPts`, `runDeliveries`, `runOnTime`, `runIncidents`, `streak`, `bestStreak`) are completely decoupled from global 480-minute site shift rollovers (`onShiftEnd`). When your 3-minute countdown expires, `runFinished` becomes `true` and the **3-Minute Blitz Complete** modal (`#runEnd`) opens with your Final Score, Best Streak, Pallets & PPM (`computeDriverPpm`), Shift Rank, and Safety Record.
  - **🌐 Free Range (`'freerange'`)**: Open-ended sandbox driving with no personal countdown timer, normalized by **PPM** (Points Per Real Minute) and **On-Time %** (`computeDriverOnTimePct`) on the leaderboard. Drivers can switch modes at any time via `{ type: 'setRunMode', mode }` from the contract pick sheet or by clicking the mode segment of the run capsule (`[data-role="run-mode-pill"]`). A real switch (or restarting a finished run) starts a **completely fresh run** (`setDriverRunMode` → `startDriverRun`): run points, deliveries, streak, combo and fare stats reset (nothing carries into a new Blitz clock), Free Range PPM is measured from the switch (`runStartedAt = w.t`), and the hand is re-dealt for the new mode.
- **Fast Pit-Stop Charging & Limp Mode at `0%` Battery**:
  - Reaching `0%` battery in Blitz mode **does not end your run**. Instead, at `0%` battery, Speed Boost is disabled and top speed drops to `55%` (`batFactor = 0.55`, or `0.72` below `10%`), allowing you to limp to any green charger pad.
  - Stopping on a charger pad automatically engages fast pit-stop charging (`15%/s` plus any card `chargeBonus`, recharging `0% → 100%` in ~6.7 real seconds), or you can press `E` on a charger pad.
  - At `0%` battery, `E` only drops or stows pallets you already carry, or charges; new pickups are refused with a "charge first" hint. Rejoining at `0%` while your Blitz clock is still running keeps your vehicle and run; only a vehicle outside a live Blitz is replaced.
- **Run end releases everything you held**: when a Blitz clock hits `00:00` (or your vehicle is removed), unresolved active cards expire (`Contract expired`). Claimed and carried orders go back to `open` for anyone. Your route pallets lose their `reservedFor` / `card` tag, and fare and hand offers are cleared. Every new vehicle (Run N+1) is dealt a fresh hand.
- **Taking the wheel of an AI truck** (`takeWheel`) parks your dedicated `DRV-*`. Its Blitz clock pauses (no movement, drain or run end), and the clock is shifted forward by the time you were away when you return. The AI's stats are stashed and restored on `release`. Your run on the truck never carries over to the AI, and card perks apply only to the vehicle you are actually driving.
- **Post-Run Slot Release, AFK Eviction, Free-Range Contention Lease & FIFO Waiting Queue**:
  - **Post-Run Driver Eviction (`runEvicted`)**: When a 3-Minute Blitz finishes (`reason: 'run_complete'`), your temporary forklift (`DRV-*`) is despawned and your driver seat is immediately released back to the warehouse pool while you remain connected in spectator Floor view.
  - **60-Second AFK Timeout & 5-Minute Free-Range Contention Lease**: Drivers who are inactive for **60 seconds** before starting a run or in Free Range (`reason: 'afk_timeout'` / `'idle_timeout'`) or who reach the **5-minute Free-Range contention lease** while the shard is near capacity (`drivers >= 28`, `reason: 'freerange_lease_expired'`) also release their driver slot automatically and see the eviction reason on the `#runEnd` sheet.
  - **Play Again / Get Back in Line (`Run N+1`)**: Clicking **Play again `↵`** (or **Get Back in Line `↵`** when all shards are full or you are already queued) on `#runEnd` records the completed run's score (and `bestBlitzPts`) to lifetime player stats, increments your callsign to the next run number (`Run 2`, `Run 3`, ...), and requests a fresh driver seat via `POST /api/join` (`role: 'driver'`).
  - **FIFO Waiting Queue & 20s Seat Claim Lease**: If all shards are at their 32-driver cap (>128 players across the baseline 4 shards, or scaling across dynamic overflow shards like `den-2`, `slc-3`, etc.), you are placed into the FIFO waiting queue while spectating the live floor. The Floor banner (`#floorBanner`) and `#runEnd` sheet display your live queue position, estimated wait (`~Ns`), an **Auto-join when ready** checkbox (`autoClaimSeat`, default on), and a **🚜 Take Driver Seat Now `F`** button when your **20-second seat reservation lease** (`state: 'ready'`) arrives.


---

## 2. Fares (speed rating, combo & delivery streaks)

Every delivered pallet is a **fare**, rated against a **par time** fixed at pickup (the "planner's" estimate for the loaded leg).

- **Par** (`parLoadedFor` / `parFor`): the `findPath` route from the pickup access tile to the nearest tile of the order's bay, timed tile by tile at `PAR_BASE_SPEED = 4.2` × floor-kind speed × difficulty speed, times `PAR_OVERHEAD = 1.35`, plus `PAR_DROP_TIME = 0.75` game-min of fork time. Deterministic for a given map, cones and heat. Stamped on the order as `parLoaded` at pickup (human `E` pick or AI fork timer), together with the difficulty speed at that moment (`parDiffSpeed`). If the difficulty changes mid-leg, the fare is rated against par rescaled by `stamped speed / current speed` (`ratedParLoaded`).
- **Rating** (`rateFare`), with `actual = deliveredAt − pickedAt`:

| Rating | Condition | Points multiplier |
|---|---|---|
| **Speedy** | on time and `actual ≤ 0.8 × par` | **1.5×** |
| **Normal** | everything else (or no par) | **1.0×** |
| **Slow** | `actual > 1.3 × par` **or late** (past `due`) | **0.5×** |

- **Delivery streak (stat only)**: Consecutive on-time deliveries increment `v.streak` (and update `v.bestStreak`, shown on the run capsule and results). There is **no streak multiplier** — the combo meter is the only chain bonus. Late deliveries, crashes you cause (`incident`), or dropping a pallet on boost collision reset `v.streak = 0`.
- **Fare points** = `(order value + bonuses) × rating multiplier × combo × (1 + payoutBonus)`. Bonuses: `+6` RET containment, legacy card `ptsBonus`/`p0Bonus`. `payoutBonus` is only non-zero while a **High Roller** wild card is active (+25%).
- **Combo meter** (`COMBO_STEPS`): `×1.0 → ×1.2 → ×1.5 → ×2.0` (cap). Each non-Slow fare steps it up *after* paying at the current combo. It resets to `×1.0` on a **Slow** fare, a **crash** you cause (incident; a rammed victim keeps its combo), a **dropped pallet** (boost collision) or a **spill skid**, emitting `combo_reset`.
- **Battery tip (humans only)**: `+3%` per Speedy fare, `+1%` per Normal, `+1%` extra when 2+ pallets land in one drop (batch). Slow fares tip nothing; AI never gets tips.
- **Trailer Closer**: dropping the pallet that fills a regular outbound trailer (`bay.load` reaches `cap`; not RET or transfer bays) pays a flat **+5** and steps the combo once more (`trailer_closer` event). A multi-pallet drop that overfills the trailer carries the overflow into the next load (`bay.load = load − cap`).
- **Crazy Stop (precision stop)**: braking from above `4.0 × difficulty speed` to below `0.8 × difficulty speed` arms a stop point (stopping against a wall doesn't count). A pick or drop within `PRECISION_WINDOW_MIN = 2.0` game-min whose target is inside the reach ring of that point emits `precision_stop` and advances the Crazy Stop card.
- **Calibration**: with `PAR_OVERHEAD = 1.35` the AI fleet (tactics speed 1.15, seed 424242, 3 000 ticks) rates about 0–1% Speedy (measured: 0 of 148 fares Speedy, 65.5% Normal, 34.5% Slow; Slow is mostly congestion/lateness). `PAR_OVERHEAD = 1.35` is a deliberate design choice so Speedy is effectively a human-only reward: clean lines and boost (`×2.2`) beat par. Guarded by `packages/sim/test/fare.test.ts`.

> Time units: the server ticks at 10 Hz with `dt = 0.1` game-min, so **1 game-min ≈ 1 real second**. A 3-Minute Blitz run is `BLITZ_DURATION_MIN = 180` game-min (≈ 180 s / 3 real minutes) whose clock starts on first move, first interact, or Co-Pilot (never while idle, and not on keeping cards). The contract reservation and Last Call windows are **90 game-min (≈ 90 s)** in shift (Free Range) play; in a finite blitz run they are clamped to `min(90, runLength / 3)` (`runWindowMin` → `contractReserveMin(v)` / `lastCallMin(v)`, where `runLength = runEndsAt − runStartedAt`, or `BLITZ_DURATION_MIN` before the clock starts), so a default 180-min blitz uses 60 while a shorter run never spends more than a third of itself in either window. The precision window is 2 game-min (≈ 2 s).

Every fare emits a `fare` event (`{vid, orderId, rating, actual, par, combo, pts, base, ratingMul, payoutMul}`, where `base` = order value + bonuses before multipliers and `pts = base × ratingMul × combo × payoutMul`, e.g. `8 → ×1.5 Speedy → ×1.5 combo = 18`); vehicles keep the last 10 in `fareLog` and per-run `fareTrips`, `speedyTrips`, `combo`, `comboBest` (sent on driver deltas, shown on the combo meter and run-end screen).

---

## 3. Skill Cards

At the start of each shift (or blitz run) every driver and AI agent is dealt **3 cards** and keeps at least one (`keepCards` for humans; `cards` decision kind for Gemini brains).

- **3-Minute Blitz deck (`BLITZ_DECK`)**: a Blitz run deals `BLITZ_DEAL_SIZE = 3` cards **once** at run start from a small pool of simple single-goal cards: **Speed Demon, Overdrive, Long Reach, Eco Cell, Trailer Closer, Clean Shift**. No wild cards, no route contracts / poaching, and no replacement offers during the run.
- **Free Range** keeps the full deck below (route contracts, every skill, the wild slot and auto-redraw replacement offers).

- **Permanent Perks & Legacy Modifiers**: A card's `perk` applies **only once it is completed** (`status === 'done'`); while active it gives nothing (`getCardModifiers` / `driverCardModifiers`). In **3-Minute Blitz**, completed card perks persist for the entire run; in **Free Range**, completed card perks last `180` game-min after `completedAt`. Combined perk caps (`PERK_CAPS`): speed ≤ `1.25×`, reach ≤ `+0.5`, battery drain ≥ `0.7×`, boost drain (`drainMul`) ≥ `0.65×`, charger bonus (`chargeBonus`) ≤ `+6 %/s`, fork speed ≤ `1.5×`, combo floor ≤ `×1.2`.
- **Hand limit** `HAND_LIMIT = 3` active cards; **at most one wild** card held.
- **Wild cards** (Free Range / AI only): each deal has a `WILD_CHANCE = 20%` slot for a wild card, only if you don't already hold one.
- **Auto-Redraw Replacement Deals** (Free Range only): Whenever a human driver completes, loses, or has a card poached and holds fewer than `HAND_LIMIT` active cards (`activeCount < 3`, `autoRedrawIfNeeded`) with no pending `hand.offer`, the engine automatically deals a 1-of-2 replacement offer (`dealCards(w, key, true)`) so drivers always have fresh objectives. Blitz runs never get replacement offers.
- **humanOnly** cards are never dealt to AI agents (and are filtered out of the brain prompt).
- **Route contracts** (purple pallets, `type: 'route'`; Free Range deck only): `Zone → Bay` deliveries. Their pallets are **reserved for the owner** for `contractReserveMin(owner)` game-min — `CONTRACT_RESERVE_MIN = 90` (≈ 90 s), clamped to a third of a blitz run (rivals and AI can't claim or pick them). After that a rival can take them; delivering one **poaches** it: the owner's card is lost (`poach` event with `cardId`) and the owner gets a replacement offer. Perk: `+0.1` reach.
- **User cards are perk cards** (`Turbo Courier`, `Tele-Fork Extension`, `Regen Capacitor`, `Priority Broker`): like every other card they unlock their perk on completion and stay within `PERK_CAPS`. Their old payout bonuses were removed (Turbo Courier's `+4 pts/order` dropped; Priority Broker's `+12 P0 / +3 pts` replaced by `+0.15` reach; Tele-Fork reach clipped from `0.55` to the `0.5` cap). Their goals and progress rules are unchanged (Turbo Courier counts trips ≤ 6 min; Priority Broker counts on-time deliveries cumulatively).
- **Legacy modifier cards**: a card with `modifiers` but no `perk` (only possible in old persisted snapshots) still uses the legacy path — its modifiers, including `ptsBonus` / `p0Bonus` / uncapped `chargeBonus` and a `0.55` reach cap, apply while active and after completion.

| Card | Type | Goal | Pts | Perk (once done) | Notes |
|---|---|---|---|---|---|
| Speed Demon | `quick` | 2 Speedy fares | 20 | +8% speed | |
| No Slowpokes | `ontime` | 5 fares in a row without Slow | 25 | +5% speed, +0.1 reach | Slow resets progress |
| Carpool | `batch` | 2+ pallets in one drop | 20 | +0.2 reach | only dealt when feasible |
| Clean Shift | `clean` | finish the run crash-free | 20 | −15% drain | lost on a crash you cause (being rammed doesn't count) |
| Juice Saver | `charge` | finish the run above 40% battery | 15 | −15% drain | |
| Overdrive | `overdrive` | deliver 2 pallets | 10 | +15% speed | |
| Long Reach | `long_reach` | deliver 2 pallets | 10 | +0.35 reach | |
| Eco Cell | `eco_cell` | deliver 2 pallets | 10 | −25% drain | |
| Trailer Closer | `trailer_closer` | close 2 trailers | 25 | +0.1 reach | |
| Crazy Stop | `crazy_stop` | 3 precision stops | 15 | forks 1.5× faster | humanOnly; fork speed only affects autopilot/Co-Pilot fork timers |
| Combo King | `combo_king` | reach ×2.0 combo | 30 | combo never resets below ×1.2 | humanOnly |
| Beat the Planner | `beat_planner` | 3 loaded legs ≤ 0.8× par | 30 | +0.15 reach | humanOnly |
| High Roller | `high_roller` | 4 deliveries | 20 | — | **wild**; +25% fare points while active; a crash costs an extra incident penalty and burns it |
| Double or Nothing | `double_nothing` | 3 Speedy in a row | 40 | — | **wild**; any non-Speedy fare burns it |
| Last Call | `last_call` | — | +10 per Speedy | — | **wild**; pays `LAST_CALL_PTS = 10` per Speedy fare in the final `lastCallMin(v)` game-min of the run (`LAST_CALL_MIN = 90`, clamped to a third of a blitz run) or the final 90 game-min of the 480-min shift; done if it paid at least once, else expires |
| Turbo Courier | `quick` | 2 pallets within 6 min of pickup | 25 | +18% speed | old `+4 pts/order` payout dropped |
| Tele-Fork Extension | `batch` | a 2-pallet batch | 20 | +0.5 reach, +2 %/s charge | reach clipped from 0.55 to the 0.5 cap |
| Regen Capacitor | `charge` | finish the run above 40% battery | 15 | −35% boost drain (`drainMul 0.65`), +4 %/s charge | boost drain only; base drain unaffected |
| Priority Broker | `ontime` | 3 on-time pallets (cumulative) | 30 | +0.15 reach | old `+12 P0 / +3 pts` payouts replaced by reach |

| Long Haul | `long_haul` | 2 🔴 long-haul deliveries (P0, or loaded par ≥ `LONG_PAR_MIN = 14` min) | 30 | +8% speed | |
| Local Hero | `local_hero` | 4 🟢 short hops in a row (loaded par ≤ `SHORT_PAR_MAX = 10.5` min) | 20 | −10% drain | any other delivery resets progress |
| Poacher | `poacher` | reserve 2 P0 orders via order choice | 25 | +5% speed | humanOnly; progresses on `chooseOrder` (incl. the Co-Pilot timeout pick) of a P0 order |
| Rival Grudge | `rival_grudge` | out-deliver your AI rival in a `RIVAL_GRUDGE_MIN = 90` game-min window | 30 | +5% speed | **wild**, humanOnly; window clamped to a third of a blitz run (`runWindowMin`), resolved at the window end or run end; voided on keep if no AI is on the floor; a loss emits `rival_taunt` |
| Ghost Hunter | `ghost_hunter` | 1 loaded leg ≤ `GHOST_RATIO = 0.7` × par | 25 | — | **wild**, humanOnly |

> The Rival Grudge window is `RIVAL_GRUDGE_MIN = 90` game-min (≈ 90 real seconds; clamped to a third of a blitz run, i.e. 60 game-min in the default 180 game-min 3-Minute Blitz). The original plan said "3 game-min", but since 1 game-min = 1 real second that would be only 3 s; the 90 game-min window is the approved value.

---

## 3b. Order Choice, Co-Pilot & Rival (Phase 3)

Manual (non-bot, non-Co-Pilot) drivers **choose** their next order instead of having it auto-claimed:

- **Options** (`fareOptions`): up to `FARE_OPTION_COUNT = 3` orders, deterministic (no rng). The **Co-Pilot pick** (the old guide scoring: distance − 20 for P0 − 25 for your own contract + 8 if claimed + 18 per closer human) is always first, then the best-scored orders of other colour classes, then the next best. Orders claimed or reserved by someone else are excluded.
- **Colour classes** (`farClassFor`, by the loaded-leg par, vehicle-independent): 🟣 `contract` (your own route-card pallet), 🔴 `long` (P0 or par ≥ `LONG_PAR_MIN = 14`), 🟢 `short` (par ≤ `SHORT_PAR_MAX = 10.5`), 🟡 `cross` (in between). The thresholds were calibrated from the measured loaded-par distribution (p33 ≈ 10.6, p67 ≈ 13.9 game-min).
- **Choosing**: `Q` cycles the highlighted option in the order-choice strip under the objective pill and `F` (or clicking a pill) sends `chooseOrder` (rate-limited to one per `CHOOSE_ORDER_COOLDOWN_SEC = 0.25` s). The order becomes `claimed` for you and the guide arrow follows it. Each option shows its class, value, par and the Co-Pilot's real reason (e.g. `Recommended #42: 6 tiles closer than #17, P0 +20.`).
- **Co-Pilot timeout**: after `FARE_CHOICE_TIMEOUT_MIN = 5` game-min (≈ 5 s) without a choice the Co-Pilot reserves its pick (`fare_choice` event with `auto: true` and the reason). The timer keeps running while the offer refreshes; it restarts only when a new offer opens. In a Blitz run the timer is held at zero until the Blitz clock starts, so the auto-pick never fires before you drive.
- **Carpool**: carrying one pallet with a free fork slot, the options are same-bay orders only. A Carpool offer never forces a detour: on timeout it lapses for that load.
- No offer while battery < 20% with empty forks (the guide sends you to a charger), while the Co-Pilot drives, or after the run ends. Load-test bots keep the old auto-claim.
- On pickup, claimed orders bound for a different bay are released (same-bay ones are kept if forks allow).
- **Claim TTL**: a chosen order that isn't picked up within `CHOSEN_ORDER_TTL_MIN = 60` game-min goes back to `open` (`fare_choice` event with `expired: true`). Run end and despawn also release it.
- **Ghost planner**: the client draws the planner's path (`findPath`) to the highlighted order as a faint dashed ghost line (☰ → Layers → Ghost planner). Beating par by ≥ 30% (`GHOST_RATIO`) is what Ghost Hunter counts.
- **Rival** (`assignRival`): the AI agent whose shift score is closest to yours (ties → lower id), assigned at run start and reassigned if it leaves. If **any** AI vehicle claims or picks the order you are heading to (your claimed order or the Co-Pilot pick the guide arrow follows), or your assigned rival reserves any of your open options, you get a `rival_snipe` event (`{vid, rival, orderId, isRival, reason?}`, `rival` = the AI's vehicle id) carrying that AI's real last brain reason; `reason` is omitted when the AI has none (never a canned quote). At most one per `RIVAL_SNIPE_COOLDOWN_MIN = 15` game-min per driver. The order-choice strip shows a neutral (non-alert) head-to-head pill from both trucks' live `sPts`: `Rival FL-03 · 120 pts · you −15` (`you +5` / `tied`).

---

## 3c. Dispatcher's Call (A2UI minigame)

Once per **Blitz** run, near the midpoint, Gemini spots a real floor situation and asks you to make the dispatch call. Flag: `ENABLE_DISPATCHERS_CALL` on `@warehouse/site` (default **on**; see `docs/operations.md`).

- **Window**: from `DISPATCHERS_CALL_OPEN_MIN = 90` to `DISPATCHERS_CALL_CLOSE_MIN = 120` game-min into the run (≈ 1:30–2:00 of a 3:00 Blitz). Humans on a live, non-bot connection that have not opted out only. If nothing qualifies by the close, the call is skipped for that run.
- **Situations** (`detectDispatchersCallSituation`, live world counts, first match wins): an open spill → a P0 surge (open P0 ≥ `DISPATCHERS_CALL_P0_SURGE = 2`) → an outbound trailer near cap (load/cap ≥ `DISPATCHERS_CALL_BAY_FILL = 0.75`) → a hazmat backlog (open hazmat/RET orders ≥ `DISPATCHERS_CALL_HAZMAT_BACKLOG = 3`) → a dock backlog (open inbound pallets ≥ `DISPATCHERS_CALL_DOCK_BACKLOG = 3`).
- **The question**: the site sends only numeric telemetry (no player text) to `gemini-3.5-flash-lite` (Vertex AI, ADC) with a strict response schema. Gemini writes a short question and 2–3 concrete dispatch options (`DispatchParams`: source zone, target bay, priority, count, mode), plus its own pick and reason, which stay on the server until you answer. The card shows the question, the option chips and an 8 s countdown ring.
- **Pick**: you have `DISPATCHERS_CALL_PICK_MIN = 8` game-min (8 s). Picking executes the server-stored option through the same path as Floor dispatch (`dispatchOrderRoute`), then the card shows **You and Gemini agreed** or **Gemini would have picked X: reason**.
- **Score**: for `DISPATCHERS_CALL_EVAL_MIN = 30` game-min after the pick (or until run end if sooner), every dispatched pallet delivered on time (by anyone) pays `DISPATCHERS_CALL_PTS_PER_PALLET = 5`, capped at `DISPATCHERS_CALL_MAX_PTS = 25`, added to run points and shift points. A `+N DISPATCHER'S CALL` popup shows the result. Agreeing with Gemini is not scored; only the real outcome is.
- **Timeout**: no pick in 8 s → nothing is dispatched, 0 points, and the card reveals Gemini's pick with "Time's up".
- **No fabrication**: if the model call fails, times out (4 s), returns invalid output, or the agent budget is exhausted, no card appears, the error is logged and the call is skipped for that run. There is no canned fallback question.

---

## 3d. Daily Shift (`'daily'`)

One shared Daily Shift per UTC day (reset at 00:00 UTC). It is a third run mode next to Blitz and Free Range, and plays exactly like a 3-Minute Blitz: same 180 game-min clock (`isTimedRun(mode)` is true for `'blitz'` and `'daily'`), drive-first start, single opening deal with no redraws, idle-eviction suppression and run-end release. Attempts are unlimited; the best score of the day counts. The site records each player's best finished Daily run per day (`daily/{dayKey}/daily_scores/{clientId}`, humans only) and `GET /api/daily` ranks them across every shard; the client also keeps this browser's best for the day in `localStorage['warehouse.daily.best']` for the instant "new best" callout.

- **Starting one (client)**: the intro's **📅 Daily Shift #N** card ("Play the Daily"), the **📅 Daily #N** button on the contract-pick mode toggle (which also shows the modifier, reset countdown and today's best), or **📅 Daily #N** on the results sheet. All call `setRunMode('daily')` / join with `runMode: 'daily'`. A first-ever run may be a Daily if picked on the intro; otherwise run 1 stays Blitz. The run capsule reads `Daily #N · <modifier>` (tooltip: modifier blurb); the results sheet shows the day, today's best ("new best today" when beaten), the Daily leaderboard (top 5, total drivers, your rank; re-read 2.5 s after the run so your score has landed), the run tape, and **Run again ↵** repeats the Daily. The intro card and contract sheet show the current leader.

- **Same hand for everyone**: `dailyFor(dayKey)` deals `BLITZ_DEAL_SIZE` distinct Blitz-deck titles from its own `mulberry32(dailySeed(dayKey))` stream. It never reads or advances `w.rngState`, so every shard and every world seed deals the same three cards. `dailyInfo(dayKey)` returns the public `DailyInfo` (`dayKey`, `number`, `modifier`, `cards`, `resetsAt`).
- **Day attribution**: `startDriverRun` stamps `v.dailyKey` / `v.dailyMod` from the host wall clock (`World.wallMs`, set by the site server each tick; `Date.now()` otherwise). A Daily belongs to the UTC day its clock starts on: if midnight passes between the deal and the first input, `startBlitzClock` re-stamps the new day and re-deals its hand. Once the clock runs the day never changes. `CompletedRunRecord.dailyKey` carries the day.
- **Personal modifier**: one modifier per day (`dailyModifierFor`, a seeded 7-day rotation where every modifier appears once per block and never two days running). It applies only to the human on the daily run (`dailyModOf`), never to the shared floor, AI trucks or other drivers. Numbers live in `DAILY_EFFECTS`:

| Modifier | Effect |
|---|---|
| `cold_chain` (Cold Chain Day) | Cold Storage zone `W` pallets pay ×2. |
| `long_haul` (Long Haul) | Long-haul deliveries (`farClass: 'long'` or par ≥ `LONG_PAR_MIN`) pay ×1.5. |
| `express` (Express Freight) | Deadline window ×0.75 (on time means `t ≤ created + (due − created) × 0.75`); Speedy pays ×2.0 instead of ×1.5. |
| `clean_shift` (Clean Shift) | +150 at run end with zero incidents; each incident costs an extra 50 on top of `INCIDENT_PENALTY`. |
| `heavy_load` (Heavy Load) | Top speed ×0.85; every delivery pays ×1.25. |
| `combo_day` (Combo Day) | Combo ladder gains a ×2.5 step above ×2 (combo-max cards still fire once, on first reaching ×2). |
| `eco_run` (Eco Run) | Battery drain ×1.5; +100 at run end if the driver never charged (`runCharged`). |

  Run-end bonuses (Clean Shift, Eco Run) need at least one delivery.
- **Run tape**: every human run (Blitz and Daily) records `runTape`, one character per event in order: `O` on-time delivery, `L` late delivery, `X` incident. It is capped at `RUN_TAPE_MAX = 40` characters (later events are dropped), resets on a new run, and is stored as `CompletedRunRecord.tape` for the share card.
- Free Range is not affected; the `bestBlitzPts` lifetime stat stays Blitz-only.

## 4. Facility Tiers & Expansion (Up to Tier 6 / 60 Vehicles)

Each warehouse site dynamically expands its floor plan as the active vehicle count grows:
- **Maximum Tier**: `MAX_TIER = 6`.
- **Fleet Capacity Formula**: `FLEET_CAP = 24 + 6 * tier`. At Tier 6, a site supports up to **60 concurrent vehicles** (`24 + 6 × 6 = 60`), accommodating up to **32 human/pilot drivers** plus **20–28 AI agents** with headroom.
- **One Vehicle Per Driver**:
  - When a driver joins a shard, a **new player vehicle** is spawned on a free highway tile and leased to that player (`1 vehicle per player`, expiring after `5 s` without input). When the player disconnects or releases the lease, temporary player vehicles are removed.
  - Alternatively, a driver may click **"Take the Wheel"** (`takeWheel { vid }`) on any AI agent's vehicle; that AI agent's Gemini brain pauses while the human drives and resumes as soon as the human releases the vehicle.
- **Expansion & Compaction Rules**:
  - Adding player vehicles or using `Fleet +` (`fleetAdd`) increases the total vehicle count, triggering seamless map tier expansion (chunked `RenderTexture` floor re-bake on the client).
  - The facility **never shrinks during an active shift**.
  - During a **factory break** (`phase === 'break'`), the facility may compact back down to the minimum tier needed for its remaining base vehicles.

---

## 5. Multiplayer Governance Limits

Because the game runs on a public URL without login, all strategy board actions are governed by strict per-player and site-wide rate limits enforced on the authoritative site server:

| Action | Who Can Trigger | Enforced Limit | Notes |
|---|---|---|---|
| **Drive / Take the Wheel** | Anyone | **1 vehicle per player** (max 2 driver sessions per `clientId`) | Spectators can watch without leasing a vehicle. Vehicle lease expires after 5 s of no input. |
| **Rush Wave** (`rush`) | Anyone | **Site-wide cooldown of 30 game-min**; max **1 per player per game-hour** | Spawns a burst of high-value orders. Logged in the event stream with the player's name (e.g., `"Turbo-Badger: rush wave"`). |
| **P0 Order** (`p0`) | Anyone | **1 per player per game-hour**; max **3 open P0 orders** on the site simultaneously | Spawns an urgent P0 contract. |
| **Floor Dispatch** (`dispatch`) | Anyone | **10 real-second cooldown per player** (`DISPATCH_PLAYER_COOLDOWN_SEC = 10`) | Routes/spawns up to `1..6` orders from a source zone (`haz`, `cold`, `bulk`, `high`, `dock`, `any`) to a target bay (`RET`, `E1..E8`, `any`) and assigns nearest idle AI forklifts. |
| **Safety Cones** (`cone`) | Anyone | Up to **6 live cones per player**; expire after **60 game-min**; players can remove their own | Cones block/reroute A* pathfinding. Cannot be placed on shipping bays, chargers, or pickup tiles. |
| **Fleet + / −** (`fleetAdd` / `fleetRemove`) | Anyone | **+1 per player per 10 game-min**; site cap is **60 vehicles** (`FLEET_CAP`) | Only **player-added** AI agents can be removed via `fleetRemove` (core site agents cannot be despawned). |
| **Difficulty Level** (`voteDifficulty`) | **Vote by connected drivers** | Applied **immediately** when a mode has a plurality or `>= 50%` of active connected player votes (and re-evaluated at shift rollover) | Four tiers: **Easy** (`speed ×1.15`, `demand ×1.0`, `score ×1.0`), **Medium** (`speed ×1.35`, `demand ×1.3`, `score ×1.35`), **Hard** (`speed ×1.6`, `demand ×1.65`, `score ×1.75`), and **Turbo** (`speed ×2.0`, `demand ×2.1`, `score ×2.2`). The `score` multiplier only scales the Hall of Fame ranking (`scored` at shift end); live fare points are unaffected. Cannot be changed via `nlCommand`. |
| **Typed Orders** (`nlCommand`) | Anyone | **6 per player per real minute** (and **30 per IP per minute**) | Parsed by Gemini after Model Armor inspection, then clamped by the **exact same governance limiter** as the corresponding button. Ambiguous commands return a live `a2uiScreen` clarification card. |
| **Order Choice** (`chooseOrder`) | Driver (own vehicle) | **1 per player per 0.25 s** (`CHOOSE_ORDER_COOLDOWN_SEC`) | Reserves one of your `fareOffer` options; rejected picks return the sim's reason. |
| **Co-Pilot & Agent Directives** (`agentCommand`) | Driver (own vehicle or idle AI vehicle) | **6 per player per real minute** when natural-language `text` is included | Directs your own vehicle's Co-Pilot Autopilot (`autopilot: true/false`), strategy persona (`Sprinter`, `Hauler`, `Strategist`, `Sentinel`), tactics (`respect`, `speed`), zone focus (`haz`, `cold`, `bulk`, `high`, `dock`, `any`), priority (`p0`, `transfers`, `slack`, `any`), and immediate task (`charge`, `deliver`, `pickup`, `patrol`). Pressing `W/A/S/D` immediately disengages `autopilot` for manual driving; pressing `Esc` re-engages Co-Pilot. |

---

## 6. Cross-Site Transfers & Regional Factory Specialties

Each of the four regional shards has its own distinct warehouse floor layout, district architecture, visual palette, and specialized cargo models:

| Site ID | Facility Name | Specialty & Visual Theme | Cargo Models (`cargoKind`) | SKU Prefix |
|---|---|---|---|---|
| **DEN-1** | **Rocky Mountain Freight Hub** | Alpine Logistics & General Freight (Cool Slate & Pine) | Banded shipping cartons, cold-chain coolers, and hazmat drums (`boxes`) | `DEN` |
| **SLC-2** | **Bonneville Hydroponics & Nursery** | Living Botanicals & Terrariums (Greenhouse Sage & Emerald) | Terracotta planters with lush leafy crowns, blooming succulents, and nutrient tanks (`plants`) | `BOT` |
| **PHX-3** | **Sonoran Silicon & Solar Fab** | Cleanroom Wafer Pods & Cryo-Optics (Cleanroom Cyan & Cobalt) | FOUP silicon wafer pods, solar-cell array crates, and liquid-nitrogen Dewars (`tech`) | `FAB` |
| **ABQ-4** | **Mesa Verde Kiln & Artisan Works** | Adobe Pottery, Glassware & Kiln Goods (Terracotta & Turquoise) | Banded adobe amphorae, turquoise-glazed ceramics, and kiln crucible casks (`artisan`) | `KLN` |

- **Outbound (`→ network`)**: Orders tagged with `dest: { siteId }` must be delivered to one of the two east **transfer bays**. Dropping the pallet emits a `TransferOut` event and publishes a `Transfer` payload to Pub/Sub (`site-transfers`).
- **Inbound (West Docks)**: The destination site receives the Pub/Sub push at `/internal/transfer` and invokes `receiveTransfer(world, transfer)` (idempotent by `transfer.id`), placing an inbound putaway pallet at a west dock worth **8 + 5 = 13 pts** (stow at its rack, or cross-dock within 45 game-min for +10; see §1).
- **Player Site Switching**: Players can open **☰ → Network** to inspect live facility names, specialties, driver counts, facility tiers, phases, and shipped totals across `DEN-1`, `SLC-2`, `PHX-3`, and `ABQ-4`. Clicking **Switch** (`switchSite`) releases their current vehicle and reconnects them to the target shard via the lobby while preserving their `clientId` profile and lifetime score.

---

## 7. Client UI & Controls

The client is a full-bleed isometric (2.5D) floor with frosted HUD cards floating over it (HUD v3). Everything shown comes from the live site server. When nothing has arrived yet, or a call fails, the HUD shows `—` or the real error (see **Notifications** below); it never shows placeholder numbers. Disabled buttons always carry a tooltip that says why.

### Two modes: Drive and Floor

The HUD has two layouts, chosen automatically (`hudMode` in `apps/client/src/ui/mode.ts`; `body[data-mode]` is `driving` or `floor`):

- **Drive**: you hold a wheel (manual or Co-Pilot) and have not walked away from a finished run.
- **Floor**: you are watching or managing the floor. This covers not driving, and **Watch the floor** after a run. The camera is free (drag to pan, scroll to zoom; clicking a feed row pans to it).

| Region | Drive HUD | Floor HUD |
|---|---|---|
| Top left | **☰** menu button (`#menuBtn`, `M`) · GitHub link (`#githubBtn`) · Brand badge (`#brandBadge`, `Powered by Davenporter` → `https://davenporter.com`) | **☰** · GitHub link (`#githubBtn`) · Brand badge (`#brandBadge`) · KPI strip (`#kpis`): site + `Day · HH:MM` clock · Shipped · On-time · Backlog · connection pill |
| Top centre | **Run capsule** (`#run`): Blitz clock (or PPM in Free Range) · points + 🔥 streak count (on-time deliveries in a row; no multiplier) · combo × with 4 pips (shown from the first delivery of the run) · position `P n of N` with ▲/▼ since the run started. Below it the **objective pill** (`#objective`, next goal + distance or `E`), the order-choice strip (`#fare`, which also carries the rival row and the **rival reasoning pill**), the single **alert line** (`#alert`, see Notifications) and the 🛡 **shield card** (`#shieldCard`). | — |
| Top right | **Contracts** card (`#contracts`, 250px, collapsible): one row per contract with a segmented progress bar; a replacement "pick 1 of 2" offer slides in here | Floor banner (`#floorBanner`): `Floor view · <status>` (after a run: `your run is over · N pts`) and **🚜 Drive `F`** (or **Play again** after a run; disabled with a reason when the driver cap is reached) · event feed (`#feed`, last 3 items, fading after 6 s) · surge relocation pill (`#reloc`) |
| Bottom centre | **Dash** (`#dash`): Battery meter (shown below 50%, while charging, or once boost starts draining battery) · driving keys legend (`WASD` Drive · `E` Pick / Drop) · **Boost** meter (hold it, or `Shift`/`Space`) · Co-Pilot toggle (`C`) · Drive camera toggle (`R`, `Fixed floor` / `Forklift up`) · key hints (`↵` Chat · `Tab` Standings · `?` Controls) | **Floor orders** bar (`#orders`) · fleet ± stepper · 💬 Ask |
| Bottom left | Docked Order Choice strip (`#fare`, compact `Q · Next Order` chip in Arcade HUD) | Inspector (`#inspector`) while a vehicle is selected |

**Arcade HUD (default) vs. Dispatch HUD (`hudStyle`: `'arcade' | 'dispatch'`) & Arcade Iso Steering**:
- **Arcade HUD (`'arcade'`, default, `localStorage['warehouse.hud.style']`)**: Keeps the top windshield clear while driving — top-center shows only the **Run Capsule** (with popping combo badge and inline Crisis chip) plus one compact **Objective Pill** (merged with Co-Op wave progress when in Co-Op), while `#fare` docks compactly in the bottom-left above `#dash` so HUD pills never overlap world-space `E ·` tags in Iso or Chase Cam. Switch to **Dispatch HUD** (`'dispatch'`) or toggle HUD density via **☰ → Settings** or `V`.
- **Arcade Iso Steering (`arcadeIsoSteer`, opt-in, default `false` in Fixed-Floor Iso, `localStorage['warehouse.input.arcadeIso']`)**: Classic car steering (`W` = forward, `S` = brake/reverse, `A/D` or `←/→` = steer left/right) is the default across all cameras. When opted in under **Fixed Floor** Iso, screen directions map to world angles (`screenVectorToWorldAngle` → `moveAngle`, matching the touch thumbstick) so pressing Up/Left/Down/Right steers straight toward that direction on screen. In **Chase Cam**, **Cab View**, and **Forklift Up (`headingUp`)**, keyboard driving always uses classic steering. Toggle in **☰ → Settings → Camera / Controls**.

**Driving Camera Orientation Modes (`driveCameraMode`: `'fixed'` vs. `'headingUp'`)**:
- **Fixed Floor (`'fixed'`, default)**: The warehouse floor stays locked in its standard 2:1 isometric aspect (`cam.rot = 0`) while your forklift rotates on the board as you steer.
- **Forklift Up / Rotate Floor (`'headingUp'`)**: While driving, your forklift stays pointed straight up (`-sy`) on screen and steering rotates the warehouse floor orientation beneath you (`cam.rot = -3π/4 - angle`) around your forklift's world focus point while keeping all 3D vertical extrusions (`z`) upright. The camera also looks ahead: your forklift is anchored in the lower quarter of the screen (`HEADING_UP_ANCHOR_Y = 0.78` of viewport height, eased when toggling) so most of the view shows what is in front of you rather than behind. Returning to Floor view smoothly restores `cam.rot = 0`.
- Players can switch modes at any time by pressing **`R`**, clicking the **`R` Fixed floor / Forklift up** button in `#dash`, toggling **🧭 Drive Camera** on the `#help` Intro page (`[data-role="intro-drive-camera"]`), or using **☰ → View → Drive camera (`R`)** and **☰ → Settings → Camera**. Persisted in `localStorage['warehouse.camera.driveMode']` and configurable via `?driveCamera=headingUp` (or `?camera=rotate`).

- **Cab View (first person, `cabView`, default off)**:
  - Toggle with **`P`**, **☰ → View → Cab View**, **☰ → Settings → Camera → Cab View**, or **🪑 Cab View** on the `#help` Intro page (`[data-role="intro-cab-view"]`). Persisted in `localStorage['warehouse.camera.cabView']`; `?view=cab|iso` (or `?cab=1|0`) overrides. Cab View only draws while you drive. Floor mode always uses the iso view.
  - The camera sits at the operator seat looking down the mast on the unified Three.js WebGL stage (`apps/client/src/webgl/unifiedRenderer.ts`), transitioning smoothly via a 450 ms `CameraMorph` (instant under `prefers-reduced-motion`). Under `?gfx=2d` or without WebGL, the client uses the lean Canvas2D fallback and shows a "Cab View unavailable" error if Cab View is requested without WebGL.
  - The world uses the same shapes and site palettes as the iso view: racks, structs, pallets, dock rigs and forklifts are recorded from the same scenery builders (`drawRack`, `drawCargoItem`, `rigParts`, `vehicleParts`, …) into instanced 3D boxes.
  - Controls: keyboard tank steering is unchanged (W/S throttle, A/D steer). In the cab, the touch stick is **throttle + steer** (up = go, sideways = turn) instead of an absolute direction. The camera turns with the truck, so an absolute `moveAngle` would keep re-aiming as you turn.
  - Drag the cab view (mouse or one finger) to look around. Release, and it springs back down the mast. Nearby rival callsigns and battery bars follow the **Labels** layer.
  - **Lift Mode is forced on while in the cab** (`store.isRackLiftActive()`). While lifting, the head tilts up toward the forks. A **fork laser** turns green or amber when your blades are in the perfect or clean window. Translucent **tolerance slabs** on the target rack face show the server's exact windows. A **Fork Cam** picture-in-picture rides the carriage (clamped cleanly above the docked mast gauge at the right edge so the two never overlap). With `prefers-reduced-motion`, there is no tilt and no Fork Cam.
- **Chase Cam (third-person follow, `chaseView`, default off)**:
  - Toggle with **`K`**, **☰ → View → Chase Cam (`K`)**, or **☰ → Settings → Camera**. Places a perspective camera behind and slightly above your forklift so you can read aisle corners and load sway directly while driving on the WebGL stage (automatically returns to Iso in Floor view).

On mobile and iPad touch devices (`pointer: coarse`), the Drive HUD displays a virtual thumbstick (`#touchStick`) and action cluster (`#touchActions`). Pulling the thumbstick in any screen direction converts the drag vector through the 2:1 isometric inverse projection (`screenVectorToWorldAngle` -> `moveAngle`, accounting for `cam.rot` in `headingUp` mode so pushing up always drives straight ahead) so the forklift smoothly turns toward that direction on the board and drives forward (`speedNow >= 0`), sliding along aisle walls on diagonal contact without backing up in reverse. Keyboard `WASD` / arrow keys continue to use classic tank controls.

### Notifications

There is no toast stack. Each event or client notice goes to exactly one place, chosen by mode (`apps/client/src/ui/notify.ts`, unit-tested in `test/ui/notify.test.ts`):

| What | Drive | Floor |
|---|---|---|
| Your own scoring / run events (fare rating, combo reset, trailer closed, crazy stop, order reserved, contract done / failed, crash, skid, contract poached, run over) | World popup over your forklift (the contracts card flashes the row that progressed) | Feed (run over: the floor banner) |
| Things you must act on: low / flat battery, a spill within 4 tiles, your own interact hints, server refusals and errors, Co-Pilot / floor commands that were not executed, floor-wide Co-Op Wave / Synced Heat / Mid-Shift Crisis announcements, and your own Shift Commander run start/end | **Alert line** (`#alert`) under the objective: one at a time, newest wins, clears after ~4 s (errors ~5 s). Battery / spill alerts are raised when the condition starts and keep live text; the same condition re-raises only after it has been gone for 30 s (`COND_REARM_MS`), so a spill at the edge of the radius doesn't keep re-popping | Feed |
| Surge relocation offer | Alert line with **Relocate** / ✕ (8 s) | Relocation pill (`#reloc`) |
| Floor-order refusals (an error within 3 s of a Floor order, a floor-wide hint such as "No free rack slot for a P0", or pressing a disabled order key) | — | One transient line above the orders bar (`#orderNote`, the cone-hint spot), ~4 s |
| Everything else: other trucks' deliveries, trailers, poaching between others, transfers, other players' run results, status notes ("Sent: …", "Resumed …") | Dropped | Feed (deduped by text, at most 3) |

Contract-pick refusals show inline in the pick sheet (`[data-role="pick-note"]`), because the sheet covers the alert line.

Overlays (one at a time; `activeOverlay`: results > contract pick > chat / standings / menu):

- **Run 1 is drive-first**: on a callsign's first run (`… Run 1` or no suffix) in a browser that has never finished a run (`localStorage['warehouse.runs.done']`), the pick sheet is skipped: the client auto-keeps one dealt card (the starter card, else the first) with `keepCards`, the run is Blitz only (the run-mode pill is locked), and a 3-step coach rides on the objective pill: **Drive to the glowing pallet → E**, **Take it to Bay X → E** (bay from your real cargo / the server guide), then **Nice! +N** (N from your real `fare` event) for 4 s. The pick sheet returns from Run 2.
- **Contract pick sheet** (`#pickSheet`, Run 2 on): Blitz deals 3 cards; you keep 1–3 (`1 2 3` toggle, `Enter` keeps them). Keeping cards does not start the clock: your first drive or interact does. `Esc` tucks the sheet away; the contracts card then shows an "offer waiting" row that reopens it.
- **Standings sheet** (`#standingsSheet`, hold `Tab`): live drivers table (#, Driver, Pts, Best ×) with your row tinted, the **gap to next** place, and the difficulty vote (`voteDifficulty`, the only place to vote).
- **Results sheet** (`#runEnd`): opens only when a 3-Minute Blitz clock hits `00:00` (at 0% battery the forklift limps; the run does not end). The header carries **▲/▼ N vs last run** (`[data-role="run-delta"]`, from the last finished run's points kept in `localStorage['warehouse.runs.lastPts']`). It shows points · final position (▲/▼ from the start of the run) · deliveries (+ speedy share) · best combo, then a ✓/✕ contracts line. When there is real data, a **You vs Gemini** recap (`[data-role="ai-recap"]`) lists the top 3 rival decisions that mattered most to you (contract > cards / hazard > tactics, plus any that touched orders offered to or carried by you), each with the model's verbatim note and measured latency, and your Co-Pilot directive echoes with whether each executed; the section is omitted when there is none. There is one primary button, **Run again `↵`** (`data-role="play-again"`, `.go`), which re-joins or re-queues in Blitz mode (`'blitz'`) with an incremented `<Callsign> Run N` label. **Free Range** (`data-role="go-freerange"`) and **Watch the floor** (`data-role="watch-floor"`, or `Esc`) are secondary `.ghost` buttons.
- **Fare popup**: each delivery's popup shows the real breakdown from the `fare` event, e.g. `8 → ×1.5 Speedy → ×1.5 combo = 18` (`base` → rating multiplier → combo → card payout multiplier, multipliers of 1 omitted). Without those fields it falls back to `+18 SPEEDY ×1.5`.
- **Rival reasoning pill** (`[data-role="rival-reason"]`): your rival's (`me.rivalId`) latest real Gemini decision from the `brainDecision` broadcast, e.g. `🧠 FL-03 Sprinter: "<note>" · 410 ms`. Nothing is shown until a decision with a note arrives. When any AI takes the order you were heading to (`rival_snipe`), a speech bubble over that AI shows its real `reason` (or the event text when it has none).
- **🛡 Shield card** (`#shieldCard`): when Model Armor blocks one of your typed commands, `🛡 Blocked · L2 input · pi_and_jailbreak` (layer, stage and filter from `commandEcho.armor`) plus a per-session strike counter, for 6 s, instead of the generic refusal line.
- **Chat** (`#chat`, `Enter`): a **🤖 Co-Pilot / 🏭 Floor** toggle. Co-Pilot sends `agentCommand` to your own forklift; Floor sends `nlCommand` (shows the remaining per-minute budget).
- **HUD Minimal** (`V`, saved in `localStorage`): hides the dash driving-keys legend, key hints and the contracts card.

### ☰ Menu

The menu (`#menu`) opens flyouts beside it:

| Group | Items |
|---|---|
| Floor | **Team Standings** (`B`) · Fleet · Drivers (online count) · Value created · Network (live sites, Switch) |
| View | Layers ▸ (Routes · Traffic heat · Labels · Ghost planner) · Day history (`H`, the drawer) · HUD Full / Minimal (`V`) · Drive camera (`R`, `Fixed floor` / `Forklift up`) · Chase Cam (`K`, 3rd-person follow) · Cab View (`P`, first person) · Daily Ghost (`O`, `#1 · My Best · Off`) |
| Co-Pilot | Tune Co-Pilot (`G`, Co-Pilot & Agent Designer modal) |
| Game | **Modes ▸** (Unified 6-Mode Picker: Blitz, Daily, Co-Op Waves, Blitz Heats, Floor Trials, Shift Commander) · **Wardrobe** (`U`, Mastery Wardrobe) · Settings (Camera, Visuals & Sound, Gameplay) · Leaderboard & awards (`L`) · How to play (`?`) · What's new |

- **Settings (`☰ → Settings`) — Visuals & Sound**:
  - **Shift Lighting** (default **ON**, `localStorage['warehouse.gfx.shiftLighting']`): subtle architectural daylight progression synced read-only to the shard's 480-minute shift clock (morning → midday → golden shift change → cool twilight with forklift headlights, amber beacons, and charger glows, maintaining a `>= 75%` readability floor). Turning it **OFF** locks constant midday daylight.
  - **Particles & Lean** (default **ON**, `localStorage['warehouse.gfx.fx']`): tire skid marks, boost dust, delivery/impact bursts, and inertia-driven cargo stack lean while driving.
  - **Sound FX** (default **OFF** — muted by default, `localStorage['warehouse.audio.enabled']`) + **Volume** slider (`0–100%`, default **45%**, `localStorage['warehouse.audio.volume']`): zero-asset procedural Web Audio synthesis for the electric forklift motor, hydraulic mast, and gameplay cues (ascending combo fares, precision stops, rack-lift grades, picks/drops, trailer closers, incidents). Unlocks only on a user gesture and auto-suspends while the tab is hidden.
  - **2D Debug Fallback (`?gfx=2d`)**: the client renders on the unified Three.js WebGL engine by default (falling back automatically to Canvas2D if WebGL is unavailable). Append `?gfx=2d` to the URL to force the lean Canvas2D fallback renderer for debugging (`?gfx=3d` explicitly selects WebGL).
  - **Reduced Motion (`prefers-reduced-motion: reduce`)**: automatically respected across the renderer and HUD — Iso ↔ Cab transitions snap without the 450 ms morph, particles/skids/live cargo lean and pulsing beacons are suppressed, Cab View skips head tilt and Fork Cam PiP, and CSS HUD micro-animations are disabled.

- **Team Standings** (`#standFly`, formerly the Strategy board): every AI driving style and the Humans, ranked by orders/hr **per truck** (so a style does not win by headcount), from the server's `stats.board`. Clicking a row highlights that team on the floor.
- **🏆 Leaderboard & awards** (`[data-action="open-leaderboard-modal"]`, `L`) opens the **Full-Screen Leaderboard & Silly Superlatives** modal (`#leaderboardModal`). It shows Live Shift Standings, Floor Superlatives & Silly Awards, and Cross-Site Network Champions & Shift Hall of Fame.
- **Title Screen (`#help`)**: opens on boot unless `localStorage['warehouse.help.seen'] === 'skip'` (`shouldShowHelpOnBoot`) over a translucent backdrop so the live 3D warehouse floor stays visible behind it. Its header includes a GitHub repository icon link (`.intro-github-link` → `https://github.com/davenportjw/freightfloor`), its footer includes a `Powered by Davenporter ↗` pill link (`.intro-powered-link` → `https://davenporter.com`), and its hero title stage (`[data-pane="rules"]`) puts immediate play controls upfront: the **FREIGHT FLOOR** emblem and live shard pill, **Pick Your Ride** 3-class strip (`Counterbalance` · `Reach` · `Speedster`), compact **View** (`Iso` / `Chase` / `Cab`) and **🔊 Sound ON/OFF** pills, the primary **`▶ PLAY`** CTA (`[data-action="close-intro"]`, or `Enter`, plus secondary `★ Floor Trials` link), and the compact **6-Mode Arcade Strip** (`#modePickerSlot`) showing live Floor Trials stars & platinums. Detailed step-by-step rules, scoring chips, and the **All controls** table (`TOUCH_CONTROLS` on coarse-pointer viewports) live cleanly in a secondary **Controls & Rules** tab alongside **🧠 How the AI works** (`[data-intro-tab="ai"]`, The AI Inside & Decision Lifecycle) and **✨ What's new** (`[data-intro-tab="whatsnew"]`). Pressing **`▶ PLAY`** closes the screen and puts you in a forklift (`quickDrive()`); pressed before `welcome` arrives, it shows **Connecting…** and drives as soon as connected. No other hotkey fires behind the title screen.
- **Resume code**: when the lobby returns `resumeToken` on a human join, the client stores it in `localStorage['warehouse.resumeCode']` and shows it as **Your resume code** with a **Copy** button in the Drivers panel (`[data-role="resume-code"]`). Pasting it into the **Resume** field in the Drivers panel sends it as the join request's `resume`; on success the client adopts the returned `clientId` (a different identity reconnects on a fresh socket). The raw `clientId` in `localStorage['warehouse_client_id']` is a private credential for lobby calls: only the lobby's `JoinResponse.clientId` (fresh join or resume) may replace it, never `welcome.you.clientId` or any other site-sent id (those are publicIds, and the client refuses any `p1_…` value; `apps/client/src/identity.ts`), and it is never displayed. The client keeps `JoinResponse.publicId` to highlight its own `/api/network` leaderboard row (`row.publicId`, falling back to `row.clientId`; then `welcome.you.clientId`). A bare callsign only resumes on the browser that already owns it. A bad code shows the lobby's `invalid_resume_code` message under the field. A `503 queue_unavailable` from `/api/join` is shown in the connection line with the normal reconnect countdown; from `/api/queue*` it raises one **Waiting line unavailable** alert per outage while polling keeps retrying.

### Floor orders

The Floor HUD's bottom bar (`#orders`, keys `1`–`4`). Button state comes only from the server's per-player `floorOrders` status, counted down locally between updates, plus the `limits.*` caps. Before the status arrives, a button is disabled with a reason and shows `—`. Cooling buttons show the seconds left and a ring.

| Key | Order | Notes |
|---|---|---|
| `1` | **⚡ Rush** | Rush the whole floor. While active it shows the game-minutes left. |
| `2` | **★ P0** | Post an urgent P0 order. Shows `open/max`; disabled at the site cap. |
| `3` | **🚧 Cones** | Cone mode: a ghost cone follows the cursor (red when the tile is not allowed: bays, chargers, pickups, vehicles, racks). Click places or removes; **right-click removes one of your own cones**; your cones get a teal ring. `Esc` finishes. Shows `mine/cap`. |
| `4` | **📦 Dispatch** | Drawer (`#dispatchPop`): From zone · To bay · pallets ± · ★ P0 · **Send** (`Enter`). While it is open, the map tints the source racks teal and the target bay blue, with a dashed line between them. |

The fleet stepper adds or removes AI agents (shared cooldown; only removable agents can go). **💬 Ask** (`Enter`) opens the chat on the Floor target.

### Hotkeys

Hotkeys never fire while you are typing in a text box (the one exception: `Esc` on an A2UI screen closes it). Driving keys are only captured while you are driving. Some keys mean different things in the Drive HUD, the Floor HUD, and the contract pick sheet.

**Single modal policy** (`topLayer` in `apps/client/src/ui/modal.ts`). Exactly one layer is "on top", by this priority: intro (`#help`) > results sheet > contract pick sheet > Agent Designer / Leaderboard / Wardrobe / Heat Lobby / Shift Commander Setup modal > Dispatcher's Call card > A2UI builder > chat / standings / menu. That layer gates every hotkey and the driving keys:

- **Blocking layers** (intro, results, pick sheet, Agent Designer, Leaderboard, Wardrobe, Heat Lobby, Shift Commander Setup) swallow the driving keys (W A S D / arrows / Shift / Space / E) and get only their own keys: intro `Enter`; results `Enter`; pick sheet `Enter` and `1 2 3`; Agent Designer `G`; Leaderboard `L`; Wardrobe `U`; Heat Lobby `Esc`; Shift Commander Setup `Esc`. Keyboard focus is trapped inside the intro, Leaderboard, Wardrobe and results sheet while they are open, and returns to where it was when they close.
- **In-HUD cards** (Dispatcher's Call card, A2UI builder) let you keep driving, but no other hotkey fires while they are up; `Esc` closes them.
- Opening the results sheet closes the Agent Designer and Leaderboard. A modal opened on top of a sheet (for example **Full standings** from results) hides that sheet until the modal closes, so `Enter` never acts on a sheet you cannot see.

| Key | Action |
|---|---|
| W A S D / arrows | Drive (instant manual takeover from Co-Pilot; only while driving; key auto-repeat is ignored and keys are released when the window loses focus) |
| Shift / Space | Speed boost (+120% speed; collisions drop carried pallets!), or hold the Boost meter |
| E | Pick up / drop / charge (only while driving; the map tag says which: `E · Pick up #id`, `E · Drop at Bay X`, `E · Charge`) |
| Q | Cycle the highlighted order option (only while driving with an order choice open) |
| F | Drive HUD: reserve the highlighted option (`chooseOrder`; clicking a pill also works) · Floor HUD: 🚜 Drive (jump back in) |
| Enter | Open chat · intro: Start driving · pick sheet: keep the cards · results: Run again · dispatch drawer: Send |
| Tab | Hold to show the Standings sheet |
| C | Co-Pilot on / off: hand the wheel to your Co-Pilot or take it back (only while driving, with no sheet open) |
| M | Open / close the ☰ menu |
| V | HUD Full / Minimal |
| R | Drive camera: Fixed floor vs Forklift up (rotate floor orientation while driving) |
| K | Chase Cam on / off: 3rd-person follow camera behind your forklift (while driving) |
| P | Cab View on / off: first-person from the forklift seat (while driving; turns Lift Mode on) |
| X | Honk your equipped forklift horn (only while driving) |
| O | Cycle Daily Shift ghosts: #1 · My Best · Off (while driving) |
| 1 2 3 | Contract pick sheet: toggle card 1 / 2 / 3 · Co-Op intermission: vote perk 1 / 2 / 3 |
| 1 2 3 4 | Floor HUD: Floor orders: 1 ⚡ Rush · 2 ★ P0 · 3 🚧 Cones · 4 📦 Dispatch |
| B | Floor HUD: open / close Team Standings |
| G | Open / close Co-Pilot & Agent Designer modal (`#agent-designer-modal`) |
| T | Take the wheel of the selected vehicle |
| H | Open / close the day history drawer |
| L | Toggle Full-Screen Leaderboard & Silly Superlatives modal (`#leaderboardModal`) |
| U | Open / close the Mastery Wardrobe modal (`#wardrobeModal`) |
| Esc | Close things only: the top layer first (intro, results, pick sheet, Agent Designer, Leaderboard, Wardrobe, Heat Lobby, Shift Commander Setup, Dispatcher's Call card, A2UI screen), then the menu / flyout / dispatch drawer, finish cone placing, hand back an AI vehicle, deselect, or close the drawer (in that order). On the pick sheet it tucks the deal away; on results it means Watch the floor. It never toggles the Co-Pilot (that is `C`). |
| ? | Open the Intro & Rules page (`#help`); `Esc` or the close button dismisses it |

This table, the in-app **All controls** table (`HOTKEYS` in `apps/client/src/ui/hotkeys.ts`) and the real key resolver (`resolveHotkey`) are kept in sync by `apps/client/test/hotkeys.test.ts`, which checks in both directions across the Drive, Floor and pick-sheet contexts.

Typed orders go through Model Armor and the same limiter as the buttons. Natural-language district/bay routing commands (e.g. `"get hazmats to returns"`, `"move cold storage to bay E2"`) execute directly via `dispatchOrderRoute`, while ambiguous or exploratory commands (e.g. `"help"`, `"what can I do"`, `"reroute"`) open the live `a2uiScreen` clarification builder.

## 8. Floor Trials

**Floor Trials** (`/trials.html`, also on the intro screen and in the ☰ menu) is a solo level mode. Each level is a short delivery puzzle on the Denver floor: lift the listed pallets, stack them, and drop them at their dock bays. The level list and the game share one screen. Pick a level on the left rail and play it in the stage. The rail has two sections: **Getting started** (levels 1–6 teach the basics) and **Challenges** (levels 7–18 add one twist at a time, then combine them); challenge cards show tags for their mechanics. Everything runs in the browser. The rules live in the deterministic sim module `packages/sim/src/trials.ts`, with the challenge mechanics in `trialMechanics.ts` and levels 7–18 in `trialChallenges.ts`.

### Rules

| Rule | Detail |
|---|---|
| Stack | Each level sets `stackMax` (1–3 pallets). `E` lifts the nearest listed pallet (within 1.6 tiles, while stopped) or drops every carried pallet for that bay (within 2.1 tiles of the bay). |
| Load sway | The stack is a damped spring (`SWAY_K = 18`, `SWAY_C = 3.5`). It is driven by turning × speed and by hard braking. Taller stacks sway more (`SWAY_GAIN = [0, 0.55, 1, 1.55]`). The **LOAD** meter shows the sway. At 1.0 the top pallet falls next to the truck, which costs **1 strike**. Full speed in a full turn tips a 3-stack, while 1 pallet holds steady. |
| Boosting with a load | Boost is a risk, not a ban. A straight boost never sways the stack. Above cruise (`SWAY_BOOST_KNEE = 4.25`), only half the extra speed feeds turning sway (`SWAY_BOOST_SLOPE = 0.5`). A steering tap at boost speed is survivable with a full stack, but a boosted bend still tips 2–3 pallets. Letting go of boost snaps the truck back to cruise and lurches the stack (`SWAY_LURCH`, about 0.5 on the meter for a 3-stack). Braking lean is capped at the boost brake (`SWAY_BRAKE_MAX = 14`), so braking hard out of a boost on a straight is safe. |
| Impacts | Hitting something at more than 1.65 tiles/s (a speed drop greater than 1.5 in one tick that leaves the truck below `IMPACT_REST = 1.0`; letting go of boost is never an impact) jolts the stack in proportion to your speed. With a tall load, that is usually enough to topple a pallet. A boost crash drops the whole load as 1 strike. Fallen pallets stay on the floor and can be lifted again. |
| Falling racks | Hitting a rack at more than 2 tiles/s damages it. Racks warn on the first hit and fall on the second (`rackHp` 2, or 1 on Wobbly Racks). A fallen rack drops debris onto a neighbouring floor tile, blocking it for 20 s, and costs 1 strike. |
| Spills | Crossing a spill faster than 1.2 tiles/s kicks the stack once per puddle. Creep across or drive around. |
| Strikes | **3 strikes fail the level** (`TRIAL_MAX_STRIKES`). |
| Stars | Par time is the sum of planned trips at cruise speed (`TRIAL_PAR_SPEED = 3.15` tiles/s) plus 0.6 s per pick and per drop stop (`trialPar`). Trips follow the level's pallet order: outbound pallets share a trip per bay, inbound pallets per source dock, up to `stackMax`. Battery levels add the cheapest single charger detour with just enough charge; dock-window levels add the wait for each shut door; `parScale` then scales the total. ★★★ means within 1.25× par, ★★ within 1.7× par, ★ any finish. Each strike lowers the cap by one star (1 strike caps at ★★, 2 strikes at ★). The clock starts on your first input. |
| Unlocks | A level unlocks once the previous level has at least 1 star (sequential across both sections). Best stars and time are saved per browser. |

### Challenge mechanics

Every mechanic is opt-in per level through an optional `TrialLevel` field, so levels 1–6 play exactly as before (a regression test replays them bit-for-bit).

| Mechanic | Field | Rules |
|---|---|---|
| Putaway | pallet `{ from, to }` | Inbound pallets wait on the apron of a receiving dock (`W1`–`W4`, or a bay). Lift them, then stop on the glowing access tile of the marked rack slot and press `E` to **stow** (within 1.6 tiles). Bays never accept a putaway pallet. |
| Cross-dock | pallet `{ from, bay }` | Inbound pallets go straight to outbound bays. A mixed stack is fine: each bay takes only its own pallets. |
| Glass | pallet `fragile` | A stack carrying glass tips at `FRAGILE_SWAY_LIMIT = 0.55` instead of 1.0. If a glass pallet falls (topple or boost crash) it shatters and the level fails at once (not a strike). A plain pallet falling off a glass base is a normal strike. |
| Weight | pallet `heavy` | A heavy bottom pallet steadies the stack (sway gain × `HEAVY_BASE_GAIN = 0.8`); each heavy pallet resting on a light one makes it top-heavy (× `HEAVY_TOP_GAIN = 1.6`). The guide lifts heavy pallets first. |
| Cones | `cones` | Pre-placed cones block tiles and squeeze roads into one-tile gates. Clipping one is a wall hit. |
| Battery | `battery: { start, perTile, chargers }` | Charge drains by distance driven (`perTile` % per tile). Parking (below 0.3 tiles/s) on one of the level's green chargers adds `CHARGE_RATE = 30` % per second. A warning shows at `BATTERY_LOW = 20` %; at 0 % the level fails. When the charge would not last to the next target and on to a charger, the guide points at the nearest charger and holds you there until full. |
| Dock windows | `windows: { [bay]: { period, open, offset } }` | A bay accepts drops only while `(t + offset) mod period < open` on the level clock. A shut door refuses the drop with the time until it opens. Bays show **OPEN** / **SHUT** with a countdown. |
| Traffic | `traffic: [{ path, speed, phase }]` | Orange AI forklifts drive fixed axis-aligned loops (two points = a shuttle) at constant speed. Their pose is a pure function of the level clock (`trafficPose`). Coming within `TRAFFIC_HIT = 0.8` tiles stops your truck, kicks the load and costs 1 strike; the same forklift can't strike again for `TRAFFIC_COOLDOWN = 3` s. |
| Lights Out | `visibility` | Client only: everything beyond `visibility` tiles of the truck is darkened (a static, soft-edged fog that also respects reduced motion). Floor labels are hidden; the guide arrow stays visible. |

### Ghost runs

Other players' runs drive the level with you as translucent **ghost trucks**, so you can watch how a fast run takes the corners, where it stops to lift, and how it stacks. A small selector at the top right of the stage (`G` cycles it) picks the highlighted ghost:

| Option | Ghost |
|---|---|
| **World #1** (default) | The fastest shared run on this level. It is the teaching ghost. |
| **Next to beat** | The shared run just faster than your best time. |
| **My best** | Your own fastest clear, saved in this browser. It works offline. |
| **Off** | No ghosts. |

- Up to three ghosts (World #1, Next to beat, My best) are drawn at once, each labelled with callsign and time. The highlighted one is brighter and paints a faint trail of its whole route on the floor, brighter for the next 3 s, with rings where it lifted (filled) and dropped or stowed (open).
- Ghosts start on your first input and follow your level clock. They show forks, stack and sway exactly as recorded. Under *prefers-reduced-motion* the ghost stacks do not lean. On Lights Out levels the ghosts and their trail show through the fog, slightly dimmer, so the teaching ghost still shows the line.
- Every attempt is recorded. On a clear that beats your saved best time, the run is kept locally and shared with the server under your callsign (your game callsign, or the generated one if you have never joined a shift). A best that could not be shared is retried the next time you open the level.
- The server keeps only each player's fastest run per level and checks it against the level rules first (start pose, speed, stack limit, drops at the right bays while their dock doors are open, stows at the right slots, deliveries, strikes including traffic, stars). Runs are tied to a level's rules revision, so changing a level resets its ghosts.
- If the server can't be reached, the selector says so. My best still works and no ghost is made up.

### Feedback

These effects are drawn by the client only and never change the rules. Under *prefers-reduced-motion*, the shake and tumble are skipped and the stack snaps straight to its lean.

- **Bending stack:** each pallet boundary is a spring that follows the one below it (`StackWhip`), so a tall stack lags and whips into an S-curve instead of sliding as one block. Each pallet also tilts within itself.
- **Leaning shadow:** the floor shadow under the load stretches and shifts toward the lean.
- **Tipping warning:** the top pallet flashes toward red once the load passes about 55% of the tipping point, and flashes faster as it gets closer.
- **Topple:** a dropped pallet arcs from its place in the stack to the floor tile where it landed, bounces once, and scatters cartons and dust. It only becomes liftable on the floor after the bounce.
- **Impacts:** hard hits shake the screen in proportion to speed and pause the sim for 70 ms. Rack wobbles, rack falls and boost crashes shake harder, and a falling rack throws up dust.
- **Quiet labels:** the stage hides multiplayer chrome (vehicle id and battery tags, incident pills, order numbers). The pick guide reads `E · Lift pallet` or `Pallet → <bay>`. The strike ring for a fallen pallet appears only after its tumble lands.
- **Challenge overlays** (`src/trials/challenges.ts`): putaway target slots (teal, with the rack id while carried), `GLASS` / `HEAVY` tags over floor pallets, green rings on working chargers plus a **Battery** pill, bay doors tinted green/red with an **OPEN / SHUT** countdown, orange traffic forklifts with their hit ring and a dashed lane line, and the Lights Out fog. The stack pill lists carried glass / heavy pallets bottom to top, and the bottom line explains charging, shut doors, stowing and glass. Under reduced motion nothing pulses or blinks.

### Controls

Keyboard: `W A S D` / arrows to drive, `Shift` to boost, `E` to lift or drop, `R` to retry. On touch screens, an on-screen pad (▲ ◀ ▼ ▶, **Boost**, **E**) appears at the bottom of the stage. The direction buttons are held like keys.

### Levels

| # | Level | Stack | Twist |
|---|---|---|---|
| 1 | First Lift | 1 | One pallet to Bay E2 |
| 2 | Double Stack | 2 | Two pallets ride together to E1 |
| 3 | Tower of Three | 3 | Three high to E4; corners tip the stack |
| 4 | Wet Floor | 3 | Six spills on the main road (par × 1.25) |
| 5 | Wobbly Racks | 3 | Racks fall on the first hard hit |
| 6 | Rush Hour | 3 | Six pallets across bays E7 and E8 |

**Challenges**

| # | Level | Stack | Pallets | Par | Twist |
|---|---|---|---|---|---|
| 7 | Putaway | 2 | 4 | 29.6 s | Inbound from dock W2 to four marked rack slots |
| 8 | Fragile | 2 | 4 | 37.3 s | Two glass pallets to E5 / E6 |
| 9 | Heavy Bottom | 3 | 6 | 40.7 s | Three heavy pallets; stack order matters |
| 10 | Cone Maze | 3 | 3 | 27.2 s | 24 cones turn both main roads into slaloms |
| 11 | Low Battery | 2 | 4 | 70.5 s | 55 % charge, 0.6 %/tile; one charger stop at the south bank (par × 0.92) |
| 12 | Dock Windows | 3 | 5 | 50.9 s | E3 and E4 doors alternate (16 s cycle, 6 s open; par × 0.9) |
| 13 | Traffic | 3 | 6 | 51.1 s | Three forklifts shuttle across the roads at x = 40 / 45 / 50 |
| 14 | Lights Out | 2 | 4 | 26.0 s | 4.5-tile visibility, hidden cones and spills, drop at RET (par × 1.15) |
| 15 | Wet & Wobbly | 3 | 6 | 58.5 s | Nine spills and 1-hit racks |
| 16 | Cross-Dock | 3 | 6 | 77.0 s | Sort inbound W3 freight to E3 / E5 / E7 (par × 0.92) |
| 17 | Rush Hour II | 3 | 9 | 90.7 s | Traffic + alternating E7 / E8 doors (par × 1.1) |
| 18 | Night Shift | 3 | 6 | 63.1 s | Everything: dark, traffic, doors, battery, glass, heavy, putaway, spills, cones, 1-hit racks (par × 0.9) |

### Controls

| Key | Action |
|---|---|
| W A S D / arrows | Drive |
| Shift / Space | Boost (crashing drops the load) |
| E | Lift / drop |
| R | Retry level |
| G | Cycle the ghost selector (World #1 → Next to beat → My best → Off) |
| Enter | Next level (on the result card) |
| 1–9 | Pick an unlocked level |

### Multi-Site Packs, Platinum Medals, Weekly Featured Trial & Share Codes

Floor Trials expands beyond the 18 Denver Hub (`DEN-1`) levels to **36 handcrafted levels across all four regional warehouses**, plus a **Custom** tab for community share codes:

- **Regional Packs (`packages/sim/src/trialSitePacks.ts`)**:
  - **DEN-1 — Denver Hub**: 18 core levels (Getting Started 1–6 + Challenges 7–18).
  - **SLC-2 — Hydroponics Pack**: 6 conservatory levels featuring wet lanes, glass terrariums, and botanical sorting.
  - **PHX-3 — Cleanroom Pack**: 6 wafer fab levels with slick epoxy lanes, HEPA cone slaloms, timed airlocks, and AGV traffic shuttles.
  - **ABQ-4 — Kiln Works Pack**: 6 artisan kiln levels combining heavy ceramics, wobbly racks, and a Lights-Out Finale.
- **Platinum Medals**: Clearing any level with **0 strikes** in **≤ 0.85× par** earns a **Platinum** medal alongside ★★★. Total earned stars and platinums sync to `localStorage['ff.trials.v1']` and surface on the Unified Mode Picker card.
- **Weekly Featured Trial (`GET /api/trials/weekly`)**: Each UTC week spotlights a regional Floor Trial with a shared cross-player medal leaderboard (`bronze`, `silver`, `gold`, `platinum`).
- **Custom Trial Share Codes (`ff-t1_<base64url>`)**: Encode and share self-contained custom Floor Trials (`packages/sim/src/trialShareCode.ts`) on any of the four regional maps (`den-1`, `slc-2`, `phx-3`, `abq-4`). Decoded share codes are validated strictly against real map geometry, object caps, and full A* routability before launching.

---

## 9. Driving Depth, Forklift Classes, Mastery & Multiplayer Game Modes

### Tactile Driving Feel & Forklift Classes

Manual forklift driving models rear-steer slip, live inertia-driven cargo stack sway, glancing wall-scrape forgiveness, and a **Near-Miss** surge when threading cleanly past another forklift at speed. Drivers can select one of three **Forklift Classes** (`setChassis`, switchable in Free Range or before a timed run clock starts):

| Class | Speed | Turn Rate | Stack Cap (Upgraded) | Lift Window | Charge Rate | Specialty |
|---|---|---|---|---|---|---|
| **Counterbalance** | `1.00×` | `1.00×` | `2` (`3` w/ Heavy Fork) | `1.00×` | `1.00×` | Balanced workhorse with glancing wall-scrape shield |
| **Reach Truck** | `0.96×` | `1.22×` | `2` (`2`) | `1.35×` | `1.00×` | Tight-turn precision, wide rack-lift windows & narrow-aisle assist |
| **Speedster** | `1.15×` | `1.08×` | `1` (`1`) | `0.95×` | `1.30×` | Solo sprint chassis with fast battery charging |

### Regional Site Mechanics

Each regional warehouse pairs its layout and cargo theme with a signature floor rule (`packages/sim/src/engine/siteRules.ts`):

- **DEN-1 (Denver Express Hub)**: Balanced concrete grip, elevated Carpool bay pairing (`0.35`), and Express Convoy crisis bias.
- **SLC-2 (Salt Lake Botanical Conservatory)**: High share of perishable botanicals and periodic highway mist puddles (every `22` game-min, up to 2 active) that kick careless turns.
- **PHX-3 (Phoenix Silicon Cleanroom)**: Slick epoxy floors (`1.08×` speed, `0.72×` braking, `1.25×` lateral slip) plus timed cleanroom airlock bay windows (`40` game-min cycle, `30` min open, `1.15×` airlock drop bonus).
- **ABQ-4 (Albuquerque Kiln Works)**: Heavy/fragile artisan freight and the east staging **Kiln Heat Zone** (`x >= 46`), trading `1.25×` battery drain for `1.30×` delivery payouts.

### 3-Act Blitz Pacing & Mid-Shift Floor Crises

Every 3-Minute Blitz naturally unfolds across three acts:
1. **Act 1 — Opening Deal**: Draft contracts, lock in your forklift class, and build early combo rhythm.
2. **Act 2 — Mid-Shift Floor Crisis**: Around `55` game-min into a cycle, a shard-wide crisis triggers for `35–45` game-min (`packages/sim/src/engine/crises.ts`):
   - **Express Convoy**: Two featured outbound bays pay **2×**.
   - **Grid Brownout**: Warehouse lighting dims while chargers run **1.5×** faster and P0 orders pay **2×**.
   - **Cross-Dock Surge**: Rapid west-dock inbound drops with a **+15** cross-dock bonus.
   - **Hazmat Leak**: Highway spills spawn alongside a **+12** Returns (`RET`) bay bonus.
3. **Act 3 — Last Truck & Buzzer Beater**: Final-stretch urgency with a short grace window to finish a pallet already rolling into its bay.

### Mastery Wardrobe (`U`) & Horns (`X`)

Press **`U`** (or **☰ → Game → Wardrobe**) to open the **Mastery Wardrobe** (`#wardrobeModal`). Earn 18 server-authoritative unlocks across four cosmetic slots (**Livery**, **Operator Hat**, **Beacon**, **Horn**) by hitting real gameplay milestones (deliveries, Blitz score, streak, perfect lifts, near misses, cross-docks, crises cleared, clean shifts, and Floor Trials stars). Loadouts are validated against `GET /api/profile/cosmetics` and equipped via `setCosmetics` — never fabricated on the client. Press **`X`** while driving to honk your equipped horn (`honk`).

### Unified 6-Mode Picker

Available directly on the **Intro Page** (`#help`, alongside How to Play without interrupting Run 1's **Start driving →** flow) and via **☰ → Game → Modes**:

| Mode | Format | How to Enter |
|---|---|---|
| **3-Min Blitz** | Solo/live 3-minute scored shift with contracts & crises | Default Run 1 / Mode Picker → Blitz |
| **Daily Shift** | Seeded daily modifier + cross-shard leaderboard + Ghost Racing | Mode Picker → Daily Shift |
| **Co-Op Waves** | Shared-floor team wave quotas + intermission mutator votes | Mode Picker → Co-Op Waves (`startCoopWave`) |
| **Blitz Heats** | Synchronized 3-minute PvP races (public 4-min UTC or `?room=XXXX`) | Mode Picker → Blitz Heats (`#heatLobbyModal`) |
| **Floor Trials** | 36 solo precision levels across 4 sites + Weekly Trial + Share Codes | Mode Picker → Floor Trials (`/trials.html`) |
| **Shift Commander** | 5-minute RTS shift commanding a 3-truck AI squad | Mode Picker → Shift Commander (`#commanderModal`) |

### Co-Op Shift Quota Waves (`coop`)

Team up with every active human driver on the shard to clear escalating pallet quotas (`packages/sim/src/engine/coopWaves.ts`):
- **Wave Quotas & Timers**: Wave 1 starts at a `10`-pallet base quota (`+5` per wave, scaled smoothly by active human driver count) with `90–120` game-min on the wave clock.
- **Intermission Perk Votes (`1` / `2` / `3`)**: Clearing a wave awards `100 × wave + remaining clock` bonus points and starts an **8-second intermission** where players vote (`voteCoopPerk`, keys `1`/`2`/`3` or clicking `#coopHud`) among 3 randomly offered mutators (up to 3 active simultaneously):
  - `turbo_chargers` (`2×` charger rate), `overclock_conveyors` (`+25%` conveyor bay bonus), `double_p0` (`2×` P0 spawns & payouts), `blackout_2x` (warehouse floodlights dim to headlight cones with `>= 0.68` night factor for **2×** delivery score), `express_docks` (`+12` cross-dock bonus), and `extra_fork_reach` (`+0.35` tile reach).
- **Co-Op Hall of Fame**: Completed Co-Op runs record highest wave and team score to `GET /api/coop/hall`.

### Daily Shift Ghost Racing (`daily`)

While driving a **Daily Shift**, race translucent ghost trucks recorded from real runs on the same UTC day:
- On entering Daily Shift, the client fetches Today's **#1** and your **My Best** ghost tracks via `GET /api/daily/ghosts?dayKey=YYYY-MM-DD&publicId=...` (surfacing real errors cleanly and never fabricating placeholder ghosts).
- Your own run is sampled at **5 Hz** (`apps/client/src/dailyGhostRecorder.ts`) and uploaded on run finish when it sets or matches your personal best via authoritative WebSocket `submitDailyGhost` (scored strictly server-side).
- Press **`O`** (or click the Daily Ghost pill in `#dailyGhostSlot` / **☰ → View → Daily Ghost**) to cycle **`#1` → `My Best` → `Off`** across Isometric, Chase, and Cab views.

### Synchronized 3-Min Blitz Heats (`heat`)

Compete head-to-head in synchronized 3-minute Blitz races where every entrant starts on the exact same countdown with an identical seeded 3-card opening hand (`packages/sim/src/engine/heats.ts`):
- **Public & Private Rooms**: Join scheduled public heats (aligned to every **4 minutes UTC**: `:00 / :04 / :08…`) or create a private room (`POST /api/heats`, `2–16` players, default `8`) with a shareable **`?room=XXXX`** link. Opening a `?room=XXXX` URL automatically passes `roomCode` into `POST /api/join`, opens the Heat Lobby modal (`#heatLobbyModal`), and joins the room on `welcome`.
- **Live Ticker & Podium**: During the 3-minute race, a compact **P1–P8 ticker** (`#heatTicker`) tracks live standings and gap to the leader; at `00:00` the room transitions to a shared podium summary.

### Shift Commander Mode (`commander`)

Step out of the cab and direct a **3-truck autonomous AI squad** for a 5-minute (`300` game-min) tactical shift (`packages/sim/src/engine/commander.ts`):
- **Squad Setup (`#commanderModal`)**: Pick each of your 3 trucks' chassis (`Counterbalance`, `Reach Truck`, `Speedster`), strategy persona (`Sprinter`, `Hauler`, `Strategist`, `Sentinel`), and optional focus zone/bay, then launch via `startCommanderRun` (up to `2` active commanders per shard, without consuming human driver seats).
- **Live Floor Command (`#commanderHud`)**: Monitor all 3 squad trucks from the bottom command strip in Floor View and click **Quick Tune** on any truck to open the Agent Designer bound to that vehicle (`commanderOrder`).
- **Commander League Scoring (`GET /api/commander/leaderboard`)**: Squad score totals deliveries across all 3 trucks plus a **+150** zero-incident bonus (`-40` per squad incident), ranked on the Shift Commander League leaderboard.

### Play via MCP (`@warehouse/mcp-server`) & In-Browser WebMCP

AI agents can also play Freight Floor directly without manual keyboard driving:
- **Local MCP Server (`freightfloor-mcp` / `@warehouse/mcp-server`)**: runs over `stdio` or localhost `--http <port>` (`127.0.0.1`, `POST /mcp`) for Claude Code, Antigravity, Cursor, and Codex. Wraps `@warehouse/agent-sdk` + the local 10 Hz `PilotLoop` for high-level Driver play, Co-Op Waves, Blitz Heats, Shift Commander 3-truck squad commands, and deterministic headless Floor Trials solving (`list_floor_trials`, `inspect_trial_level`, `simulate_trial_plan` on real `@warehouse/sim` physics).
- **In-Browser WebMCP (`apps/client/src/webmcp.ts`)**: exposes read-only tools (`get_warehouse_network`, `get_daily_shift_leaderboard`, `get_how_to_play`, `get_live_session_state`) and bridge-gated interactive tools (`switch_game_mode`, `choose_order`, `toggle_copilot`, `set_chassis`, `start_coop_wave`, `vote_coop_perk`, `start_commander_run`, `command_squad_truck`, `honk`) via `document.modelContext` when supported by the browser. See [docs/agents.md § 8](agents.md#8-external-agent-play-playable-mcp-server-warehousemcp-server--interactive-webmcp) for full tool schemas and setup details.
