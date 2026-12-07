import { describe, expect, it } from 'vitest';
import {
  CommanderSquadStateSchema,
  type CommanderTruckSpec,
} from '@warehouse/protocol';
import {
  addVehicle,
  createWorld,
  postOrder,
  removeVehicle,
  tick,
} from '../src/engine.js';
import { FLEET_CAP } from '../src/types.js';
import {
  cleanupCommanderRun,
  COMMANDER_DURATION_MIN,
  COMMANDER_SQUAD_SIZE,
  computeCommanderScore,
  countActiveCommanderRuns,
  getCommanderRun,
  getCommanderSquadVehicles,
  issueCommanderOrder,
  MAX_ACTIVE_COMMANDERS_PER_SITE,
  onCommanderDelivery,
  onCommanderIncident,
  startCommanderRun,
  stepCommanderRuns,
} from '../src/engine/commander.js';

const BALANCED_TRUCKS: CommanderTruckSpec[] = [
  { chassis: 'counterbalance', strategy: 'Steady', focusZone: 'A', focusBay: 'E1' },
  { chassis: 'reach', strategy: 'Batcher', focusZone: 'HAZ', focusBay: 'RET' },
  { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'C' },
];

describe('Shift Commander Sim Engine (Wave 2 Lane 2D)', () => {
  it('exports expected constants and pure composite score formula with zero-negative clamping', () => {
    expect(COMMANDER_DURATION_MIN).toBe(300);
    expect(COMMANDER_SQUAD_SIZE).toBe(3);
    expect(MAX_ACTIVE_COMMANDERS_PER_SITE).toBe(2);

    // 0 deliveries, 0 incidents -> 0 (never awards free +150 bonus)
    expect(computeCommanderScore(0, 0, 0, 0)).toBe(0);
    // Clean shift bonus: 12/hr * 10 + 100% * 2 + 150 = 470
    expect(computeCommanderScore(12, 100, 12, 0)).toBe(470);
    // With 1 incident: 12 * 10 + 75 * 2 - 40 = 230
    expect(computeCommanderScore(12, 75, 12, 1)).toBe(230);
    // Heavy incident penalties clamp cleanly at 0 (never negative)
    expect(computeCommanderScore(1, 0, 1, 5)).toBe(0);
    expect(computeCommanderScore(0, 0, 0, 3)).toBe(0);
  });

  it('spawns 3 dedicated AI squad trucks with mapped chassis types, strategies, and zone/bay focus without consuming human seats', () => {
    const w = createWorld({ seed: 42 });
    const initialVehicles = w.vehicles.length;
    const initialPlayers = w.players.size;

    const res = startCommanderRun(w, {
      commanderId: 'client-alpha',
      commanderPublicId: 'pub_ALPHA1',
      commanderName: 'Cmdr Nova',
      trucks: BALANCED_TRUCKS,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const validated = CommanderSquadStateSchema.parse(res.state);
    expect(validated.active).toBe(true);
    expect(validated.finished).toBe(false);
    expect(validated.commanderPublicId).toBe('pub_ALPHA1');
    expect(validated.commanderName).toBe('Cmdr Nova');
    expect(validated.runEndsAt - validated.runStartedAt).toBe(COMMANDER_DURATION_MIN);
    expect(validated.squadVids).toHaveLength(3);
    expect(validated.squadVids.every((id) => /^CMD-[A-Z0-9]+-[123]$/.test(id))).toBe(true);

    expect(w.vehicles.length).toBe(initialVehicles + 3);
    expect(w.players.size).toBe(initialPlayers); // NEVER consumes human seats
    expect(w.commanderRuns?.['client-alpha']).toBe(res.state);

    const squad = getCommanderSquadVehicles(w, 'client-alpha');
    expect(squad).toHaveLength(3);

    // Truck 1: counterbalance -> counterbalance
    expect(squad[0]!.human).toBe(false);
    expect(squad[0]!.isPlayerVehicle).toBe(false);
    expect(squad[0]!.isCommanderSquad).toBe(true);
    expect(squad[0]!.commanderId).toBe('client-alpha');
    expect(squad[0]!.chassis).toBe('counterbalance');
    expect(squad[0]!.type).toBe('counterbalance');
    expect(squad[0]!.strategy).toBe('Steady');
    expect(squad[0]!.directive?.preferredZones).toEqual(['A']);
    expect(squad[0]!.directive?.preferredBays).toEqual(['E1']);

    // Truck 2: reach -> reach, HAZ normalized to Z
    expect(squad[1]!.chassis).toBe('reach');
    expect(squad[1]!.type).toBe('reach');
    expect(squad[1]!.strategy).toBe('Batcher');
    expect(squad[1]!.directive?.preferredZones).toEqual(['Z']);
    expect(squad[1]!.directive?.preferredBays).toEqual(['RET']);

    // Truck 3: speedster -> turret
    expect(squad[2]!.chassis).toBe('speedster');
    expect(squad[2]!.type).toBe('turret');
    expect(squad[2]!.strategy).toBe('Sprinter');
    expect(squad[2]!.directive?.preferredZones).toEqual(['C']);
    expect(squad[2]!.directive?.preferredBays).toEqual([]);

    // Floor manager removeVehicle must NEVER delete squad trucks
    expect(removeVehicle(w)).toBeNull();
    expect(getCommanderSquadVehicles(w, 'client-alpha')).toHaveLength(3);

    // Emitted commander_start event
    const startEv = w.events.find((e) => e.type === 'commander_start');
    expect(startEv).toBeDefined();
    expect(startEv?.commanderId).toBe('client-alpha');
  });

  it('validates truck count, duplicate active commander, MAX_ACTIVE_COMMANDERS_PER_SITE, and FLEET_CAP cleanly', () => {
    const w = createWorld({ seed: 7 });

    // Wrong truck count rejected
    const badCount = startCommanderRun(w, {
      commanderId: 'c1',
      commanderPublicId: 'pub_1111',
      commanderName: 'One',
      trucks: BALANCED_TRUCKS.slice(0, 2),
    });
    expect(badCount.ok).toBe(false);

    // First commander succeeds
    const r1 = startCommanderRun(w, {
      commanderId: 'c1',
      commanderPublicId: 'pub_1111',
      commanderName: 'One',
      trucks: BALANCED_TRUCKS,
    });
    expect(r1.ok).toBe(true);

    // Duplicate active run for same commander rejected
    const dup = startCommanderRun(w, {
      commanderId: 'c1',
      commanderPublicId: 'pub_1111',
      commanderName: 'One',
      trucks: BALANCED_TRUCKS,
    });
    expect(dup.ok).toBe(false);

    // Second commander succeeds with non-colliding IDs even with identical prefix
    const r2 = startCommanderRun(w, {
      commanderId: 'c2',
      commanderPublicId: 'pub_1111',
      commanderName: 'Two',
      trucks: BALANCED_TRUCKS,
    });
    expect(r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      const allVids = new Set([...r1.state.squadVids, ...r2.state.squadVids]);
      expect(allVids.size).toBe(6);
    }
    expect(countActiveCommanderRuns(w)).toBe(2);

    // Third commander rejected by MAX_ACTIVE_COMMANDERS_PER_SITE
    const r3 = startCommanderRun(w, {
      commanderId: 'c3',
      commanderPublicId: 'pub_3333',
      commanderName: 'Three',
      trucks: BALANCED_TRUCKS,
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toMatch(/Maximum active Shift Commanders/i);

    // FLEET_CAP enforcement without partial spawn
    const wCap = createWorld({ seed: 9 });
    while (wCap.vehicles.length < FLEET_CAP - 2) {
      addVehicle(wCap, { silent: true });
    }
    expect(wCap.vehicles.length).toBe(FLEET_CAP - 2);
    const capRes = startCommanderRun(wCap, {
      commanderId: 'cap-cmd',
      commanderPublicId: 'pub_CAP1',
      commanderName: 'Cap',
      trucks: BALANCED_TRUCKS,
    });
    expect(capRes.ok).toBe(false);
    expect(wCap.vehicles.length).toBe(FLEET_CAP - 2);
    expect(getCommanderSquadVehicles(wCap, 'cap-cmd')).toHaveLength(0);
  });

  it('enforces squad ownership in issueCommanderOrder and applies directives cleanly', () => {
    const w = createWorld({ seed: 12 });
    postOrder(w, { p0: true });
    postOrder(w);

    const r1 = startCommanderRun(w, {
      commanderId: 'cmd-1',
      commanderPublicId: 'pub_AAA1',
      commanderName: 'Alpha',
      trucks: BALANCED_TRUCKS,
    });
    const r2 = startCommanderRun(w, {
      commanderId: 'cmd-2',
      commanderPublicId: 'pub_BBB2',
      commanderName: 'Beta',
      trucks: BALANCED_TRUCKS,
    });
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    const myVid = r1.state.squadVids[0]!;
    const otherVid = r2.state.squadVids[0]!;
    const fleetVid = w.vehicles[0]!.id;

    // Cross-commander and normal fleet truck orders MUST be rejected
    expect(issueCommanderOrder(w, 'cmd-1', otherVid, { strategy: 'Sprinter' }).ok).toBe(false);
    expect(issueCommanderOrder(w, 'cmd-1', fleetVid, { strategy: 'Sprinter' }).ok).toBe(false);
    expect(issueCommanderOrder(w, 'cmd-1', 'NO-SUCH-TRUCK', { strategy: 'Sprinter' }).ok).toBe(false);

    // Valid directive applies strategy, tactics, focusZones, focusBays, priority, immediateTask
    const orderRes = issueCommanderOrder(w, 'cmd-1', myVid, {
      autopilot: false, // must NOT turn squad truck into human/manual
      strategy: 'Opportunist',
      priority: 'p0_first',
      focusZones: ['C', 'D'],
      focusBays: ['E2'],
      tactics: { speed: 1.35, chargeAt: 28, preemptForP0: true },
      immediateTask: 'pick_p0',
      summary: 'P0 blitz on C/D',
    });

    expect(orderRes.ok).toBe(true);
    const v = w.vehicles.find((x) => x.id === myVid)!;
    expect(v.human).toBe(false);
    expect(v.strategy).toBe('Opportunist');
    expect(v.tactics.speed).toBe(1.35);
    expect(v.tactics.chargeAt).toBe(28);
    expect(v.tactics.preemptForP0).toBe(true);
    expect(v.directive?.priority).toBe('p0_first');
    expect(v.directive?.preferredZones).toEqual(['C', 'D']);
    expect(v.directive?.preferredBays).toEqual(['E2']);

    // Charge-now directive routes truck to charger
    const chargeRes = issueCommanderOrder(w, 'cmd-1', myVid, {
      immediateTask: 'charge_now',
    });
    expect(chargeRes.ok).toBe(true);
    expect(['toCharge', 'charging']).toContain(v.state);

    // deliver_cargo releases unpicked claims while keeping carried cargo
    const carried = postOrder(w);
    const unpicked = postOrder(w);
    carried.state = 'carried';
    carried.claimant = v.id;
    unpicked.state = 'claimed';
    unpicked.claimant = v.id;
    v.cargo = [carried];
    v.orders = [carried, unpicked];
    const deliverRes = issueCommanderOrder(w, 'cmd-1', myVid, {
      immediateTask: 'deliver_cargo',
    });
    expect(deliverRes.ok).toBe(true);
    expect(v.cargo).toContain(carried);
    expect(v.orders).toEqual([carried]);
    expect(unpicked.state).toBe('open');
    expect(unpicked.claimant).toBeNull();
  });

  it('tracks deliveries, incidents, live metrics per second, and cleanly despawns & releases orders at run end', () => {
    const w = createWorld({ seed: 21 });
    const start = startCommanderRun(w, {
      commanderId: 'cmd-live',
      commanderPublicId: 'pub_LIVE',
      commanderName: 'Live Cmdr',
      trucks: BALANCED_TRUCKS,
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;

    const squad = getCommanderSquadVehicles(w, 'cmd-live');
    const nonSquad = w.vehicles[0]!;

    // Non-squad vehicle is ignored
    expect(onCommanderDelivery(w, nonSquad, true, 50)).toBeNull();
    expect(onCommanderIncident(w, nonSquad)).toBeNull();

    // Advance 60 game-min (1 game-hr = 1 real min) and record 6 on-time deliveries
    w.t = start.state.runStartedAt + 60;
    for (let i = 0; i < 6; i++) {
      onCommanderDelivery(w, squad[i % 3]!, true, 40);
    }

    const mid = getCommanderRun(w, 'cmd-live')!;
    expect(mid.deliveries).toBe(6);
    expect(mid.onTime).toBe(6);
    expect(mid.incidents).toBe(0);
    expect(mid.ordersPerHr).toBe(6);
    expect(mid.onTimePct).toBe(100);
    // 6 * 10 + 100 * 2 + 150 = 410
    expect(mid.score).toBe(410);

    // Advance to 120 game-min without new deliveries; stepCommanderRuns recomputes live rate
    w.t = start.state.runStartedAt + 120;
    const stillRunning = stepCommanderRuns(w);
    expect(stillRunning).toHaveLength(0);
    expect(mid.ordersPerHr).toBe(3); // 6 deliveries in 2 game-hours
    // 3 * 10 + 100 * 2 + 150 = 380
    expect(mid.score).toBe(380);

    // Record 1 late delivery and 1 incident
    onCommanderDelivery(w, squad[0]!, false, 10);
    onCommanderIncident(w, squad[1]!);
    expect(mid.deliveries).toBe(7);
    expect(mid.onTime).toBe(6);
    expect(mid.incidents).toBe(1);
    expect(mid.onTimePct).toBe(85.7);
    expect(mid.ordersPerHr).toBe(3.5);
    // 3.5 * 10 + 85.7 * 2 - 40 = 35 + 171.4 - 40 = 166.4 -> 166
    expect(mid.score).toBe(166);

    // Attach both carried and claimed orders + pending decision to verify complete cleanup at run end
    const carriedOrd = postOrder(w);
    const claimedOrd = postOrder(w);
    carriedOrd.state = 'carried';
    carriedOrd.claimant = squad[0]!.id;
    claimedOrd.state = 'claimed';
    claimedOrd.claimant = squad[1]!.id;
    squad[0]!.cargo = [carriedOrd];
    squad[0]!.orders = [carriedOrd];
    squad[1]!.orders = [claimedOrd];
    w.pendingDecisions.push({
      id: 'dec-cmd-test',
      agentId: squad[0]!.id,
      kind: 'contract',
      deadline: w.t + 10,
      createdAt: w.t,
      options: [],
    });

    // Advance to runEndsAt and finalize
    w.t = start.state.runEndsAt;
    const finished = stepCommanderRuns(w);
    expect(finished).toHaveLength(1);
    expect(finished[0]!.commanderId).toBe('cmd-live');
    expect(finished[0]!.state.finished).toBe(true);
    expect(finished[0]!.state.active).toBe(false);
    // Final ordersPerHr over full 300 game-min (5 game-hrs): 7 / 5 = 1.4/hr
    expect(finished[0]!.state.ordersPerHr).toBe(1.4);

    // Orders released back to 'open' and all 3 CMD-* trucks despawned with zero orphans
    expect(carriedOrd.state).toBe('open');
    expect(carriedOrd.claimant).toBeNull();
    expect(claimedOrd.state).toBe('open');
    expect(claimedOrd.claimant).toBeNull();
    expect(getCommanderSquadVehicles(w, 'cmd-live')).toHaveLength(0);
    expect(w.vehicles.some((v) => v.isCommanderSquad)).toBe(false);
    expect(w.pendingDecisions.some((d) => d.id === 'dec-cmd-test')).toBe(false);

    // commander_end event emitted
    const endEv = w.events.find((e) => e.type === 'commander_end');
    expect(endEv).toBeDefined();
    expect(endEv?.commanderId).toBe('cmd-live');
    expect(endEv?.score).toBe(finished[0]!.state.score);

    // Further orders / deliveries are rejected/ignored once finished
    expect(issueCommanderOrder(w, 'cmd-live', squad[0]!.id, { strategy: 'Sprinter' }).ok).toBe(false);
    expect(onCommanderDelivery(w, squad[0]!, true, 50)).toBeNull();

    // Run Again succeeds cleanly for same commander after finish
    const rerun = startCommanderRun(w, {
      commanderId: 'cmd-live',
      commanderPublicId: 'pub_LIVE',
      commanderName: 'Live Cmdr',
      trucks: BALANCED_TRUCKS,
    });
    expect(rerun.ok).toBe(true);
    expect(getCommanderSquadVehicles(w, 'cmd-live')).toHaveLength(3);
  });

  it('cleans up cleanly on disconnect via cleanupCommanderRun and stays deterministic across identical worlds', () => {
    const w = createWorld({ seed: 33 });
    const start = startCommanderRun(w, {
      commanderId: 'disc-1',
      commanderPublicId: 'pub_DISC',
      commanderName: 'Disconnect',
      trucks: BALANCED_TRUCKS,
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;

    const squad = getCommanderSquadVehicles(w, 'disc-1');
    const ord = postOrder(w);
    ord.state = 'carried';
    ord.claimant = squad[2]!.id;
    squad[2]!.cargo = [ord];
    squad[2]!.orders = [ord];

    const cleaned = cleanupCommanderRun(w, 'disc-1');
    expect(cleaned).toBe(true);
    expect(getCommanderSquadVehicles(w, 'disc-1')).toHaveLength(0);
    expect(getCommanderRun(w, 'disc-1')).toBeNull();
    expect(countActiveCommanderRuns(w)).toBe(0);
    expect(ord.state).toBe('open');
    expect(ord.claimant).toBeNull();
    expect(w.events.some((e) => e.type === 'commander_end' && e.aborted === true)).toBe(true);

    // Calling cleanup again is a safe no-op
    expect(cleanupCommanderRun(w, 'disc-1')).toBe(false);

    // Determinism across two identical seeded worlds with sim ticks
    const wA = createWorld({ seed: 101 });
    const wB = createWorld({ seed: 101 });
    const rA = startCommanderRun(wA, {
      commanderId: 'det',
      commanderPublicId: 'pub_DET1',
      commanderName: 'Det',
      trucks: BALANCED_TRUCKS,
    });
    const rB = startCommanderRun(wB, {
      commanderId: 'det',
      commanderPublicId: 'pub_DET1',
      commanderName: 'Det',
      trucks: BALANCED_TRUCKS,
    });
    for (let i = 0; i < 20; i++) {
      tick(wA);
      stepCommanderRuns(wA);
      tick(wB);
      stepCommanderRuns(wB);
    }
    expect(rA).toEqual(rB);
    expect(getCommanderSquadVehicles(wA, 'det').map((v) => ({ id: v.id, tile: v.tile }))).toEqual(
      getCommanderSquadVehicles(wB, 'det').map((v) => ({ id: v.id, tile: v.tile })),
    );
  });
});
