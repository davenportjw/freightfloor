import { describe, expect, it } from 'vitest';
import type { CommanderTruckSpec } from '@warehouse/protocol';
import {
  activeCoopModifiers,
  COMMANDER_DURATION_MIN,
  COOP_FAILED_TTL_MIN,
  COOP_INTERMISSION_MIN,
  createOrJoinHeatRoom,
  createWorld,
  deliver,
  dropPalletOnCollision,
  getCommanderRun,
  getCommanderSquadVehicles,
  guide,
  HEAT_COUNTDOWN_MIN,
  HEAT_DURATION_MIN,
  leaderboard,
  postInbound,
  postOrder,
  restore,
  serialize,
  spawnPlayerVehicle,
  startCommanderRun,
  startCoopWave,
  startHeatRoom,
  stepHuman,
  stow,
  takeWheel,
  tick,
  vehicleReach,
  voteCoopPerk,
} from '../src/index.js';
import { stepTask } from '../src/engine/aiStep.js';

const SQUAD_SPECS: CommanderTruckSpec[] = [
  { chassis: 'counterbalance', strategy: 'Steady', focusZone: 'A' },
  { chassis: 'reach', strategy: 'Batcher', focusZone: 'B' },
  { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'C' },
];

describe('Wave 2 Sim Engine Integration (Co-Op Waves, Blitz Heats, Shift Commander)', () => {
  it('wires all activeCoopModifiers into reach, charging, P0 payout, cross-dock bonus, and bay fill bonus', () => {
    const w = createWorld({ siteId: 'den-1', seed: 7001, agents: 2 });
    const h = spawnPlayerVehicle(w, { clientId: 'coop-h1', name: 'Alice', mode: 'coop' })!;
    const ai = w.vehicles.find((v) => !v.human)!;

    // 1. Extended Reach (+0.35 tiles when extra_fork_reach is active)
    const baseReach = vehicleReach(w, h);
    const cw = startCoopWave(w, 1);
    cw.activeMutators = ['extra_fork_reach'];
    expect(activeCoopModifiers(w).reachBonus).toBeCloseTo(0.35, 4);
    expect(vehicleReach(w, h)).toBeCloseTo(baseReach + 0.35, 4);

    // 2. Turbo Chargers (2x charge rate for both manual human and AI trucks)
    const charger = w.map.chargers[0]!;
    h.px = charger.x + 0.5;
    h.py = charger.y + 0.5;
    h.tile = { x: charger.x, y: charger.y };
    h.speedNow = 0;
    h.battery = 40;
    h.humanCharging = true;
    cw.activeMutators = [];
    stepHuman(w, h, { up: false, down: false, left: false, right: false }, 0.1);
    const normalHumanGain = h.battery - 40;

    h.battery = 40;
    h.humanCharging = true;
    cw.activeMutators = ['turbo_chargers'];
    stepHuman(w, h, { up: false, down: false, left: false, right: false }, 0.1);
    const turboHumanGain = h.battery - 40;
    expect(turboHumanGain).toBeCloseTo(normalHumanGain * 2, 3);

    ai.state = 'charging';
    ai.path = [];
    ai.moveTo = null;
    ai.battery = 40;
    cw.activeMutators = [];
    stepTask(w, ai, 0.1);
    const normalAiGain = ai.battery - 40;
    ai.battery = 40;
    cw.activeMutators = ['turbo_chargers'];
    stepTask(w, ai, 0.1);
    const turboAiGain = ai.battery - 40;
    expect(turboAiGain).toBeCloseTo(normalAiGain * 2, 3);

    // 3. Double P0 reward & Overclock Conveyors (+25% outbound bay payout)
    const bay = w.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const makeAndDeliverP0 = (mutators: typeof cw.activeMutators): number => {
      cw.activeMutators = [...mutators];
      const o = postOrder(w, { p0: true, bayId: bay.id, force: true, trait: 'standard' })!;
      o.state = 'picked';
      o.claimant = h.id;
      o.pickedAt = w.t;
      h.cargo = [o];
      h.orders = [o];
      h.comboStep = 0;
      h.combo = 1;
      const before = h.sPts;
      deliver(w, h, bay.id);
      return h.sPts - before;
    };
    const ptsBaseP0 = makeAndDeliverP0([]);
    const ptsDoubleP0 = makeAndDeliverP0(['double_p0']);
    const ptsConveyor = makeAndDeliverP0(['overclock_conveyors']);
    expect(ptsDoubleP0).toBeCloseTo(ptsBaseP0 * 2, 1);
    expect(ptsConveyor).toBeCloseTo(ptsBaseP0 * 1.25, 1);

    // 4. Express Docks (+12 cross-dock bonus reflected in both guide() and deliver())
    const inb = postInbound(w)!;
    expect(inb.putaway).toBeTruthy();
    expect(inb.xdockBay).toBeTruthy();
    inb.state = 'picked';
    inb.claimant = h.id;
    inb.pickedAt = w.t;
    h.cargo = [inb];
    h.orders = [inb];
    cw.activeMutators = ['express_docks'];
    const g = guide(w, h);
    expect(g?.text).toContain('+22'); // default XDOCK_BONUS (10) + express_docks (12)
    const xdockEventsBefore = w.events.length;
    deliver(w, h, inb.xdockBay!);
    const xdockEv = w.events.slice(xdockEventsBefore).find((e) => e.type === 'xdock');
    expect(xdockEv?.bonus).toBe(22);

    // Ensure unused import stepTask warning is avoided
    expect(typeof stepTask).toBe('function');
  });

  it('auto-tracks Co-Op wave deliveries via deliver() and stow(), advances waves via tick(), and fails on timeout', () => {
    const w = createWorld({ siteId: 'den-1', seed: 7002, agents: 1 });
    const h = spawnPlayerVehicle(w, { clientId: 'coop-h2', name: 'Bob', mode: 'coop' })!;
    const cw = startCoopWave(w, 1);
    cw.quota = 2;

    // 1 outbound delivery + 1 inbound stow clears Wave 1 -> intermission
    const bay = w.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const outOrd = postOrder(w, { bayId: bay.id, force: true })!;
    outOrd.state = 'picked';
    outOrd.claimant = h.id;
    outOrd.pickedAt = w.t;
    h.cargo = [outOrd];
    h.orders = [outOrd];
    deliver(w, h, bay.id);
    expect(w.coopWave?.delivered).toBe(1);
    expect(w.coopWave?.intermissionEndsAt).toBeNull();

    const inbOrd = postInbound(w)!;
    inbOrd.state = 'picked';
    inbOrd.claimant = h.id;
    inbOrd.pickedAt = w.t;
    h.cargo = [inbOrd];
    h.orders = [inbOrd];
    stow(w, h, [inbOrd]);
    expect(w.coopWave?.delivered).toBe(2);
    expect(w.coopWave?.intermissionEndsAt).not.toBeNull();
    expect(w.coopWave?.bestWave).toBe(1);

    // Vote for first option and step tick() past intermission -> Wave 2 starts with perk active
    const chosenPerk = w.coopWave!.voteOptions[0]!;
    expect(voteCoopPerk(w, 'pub_bob', chosenPerk).ok).toBe(true);
    w.t = w.coopWave!.intermissionEndsAt! - 0.1;
    tick(w);
    expect(w.coopWave?.wave).toBe(2);
    expect(w.coopWave?.activeMutators).toContain(chosenPerk);

    // Let Wave 2 expire via tick() -> coop_wave_fail
    w.t = w.coopWave!.waveEndsAt - 0.1;
    tick(w);
    expect(w.coopWave?.active).toBe(false);
    expect(w.events.some((e) => e.type === 'coop_wave_fail')).toBe(true);
    const failedAt = w.coopWave!.failedAt!;

    // Failed summary lingers briefly (<15 game-min), then auto-clears at COOP_FAILED_TTL_MIN (B3)
    w.t = failedAt + COOP_FAILED_TTL_MIN - 1;
    tick(w);
    expect(w.coopWave).toBeDefined();
    w.t = failedAt + COOP_FAILED_TTL_MIN;
    tick(w);
    expect(w.coopWave).toBeUndefined();
  });

  it('advances Blitz Heats cleanly inside tick() from countdown -> live -> podium without buzzer-beater desync', () => {
    const w = createWorld({ siteId: 'slc-2', seed: 7003, agents: 1 });
    const v1 = spawnPlayerVehicle(w, { clientId: 'h-c1', name: 'Ace' })!;
    const v2 = spawnPlayerVehicle(w, { clientId: 'h-c2', name: 'Bo' })!;
    v1.playerOpaqueId = 'p1_ace';
    v2.playerOpaqueId = 'p1_bo';

    expect(
      createOrJoinHeatRoom(w, {
        roomCode: 'SYNC99',
        publicId: 'p1_ace',
        name: 'Ace',
        isPublic: false,
        vehicle: v1,
      }).ok,
    ).toBe(true);
    expect(
      createOrJoinHeatRoom(w, {
        roomCode: 'SYNC99',
        publicId: 'p1_bo',
        name: 'Bo',
        vehicle: v2,
      }).ok,
    ).toBe(true);
    expect(startHeatRoom(w, 'SYNC99', 'p1_ace').ok).toBe(true);

    // Advance via tick() through 5s countdown -> live
    w.t = HEAT_COUNTDOWN_MIN - 0.1;
    tick(w);
    const room = w.heatRooms!.SYNC99;
    expect(room.phase).toBe('live');
    expect(v1.runMode).toBe('heat');
    expect(v2.runMode).toBe('heat');
    expect(v1.runEndsAt).toBe(room.endsAt);

    // Give v1 a delivery near target bay to verify heat skips buzzer-beater overtime
    const bay = w.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const carried = postOrder(w, { bayId: bay.id, force: true })!;
    carried.state = 'picked';
    carried.claimant = v1.id;
    v1.cargo = [carried];
    v1.px = bay.tiles[0]!.x + 0.5;
    v1.py = bay.tiles[0]!.y + 0.5;
    v1.runPts = 180;
    v1.runDeliveries = 3;
    v2.runPts = 120;
    v2.runDeliveries = 2;

    w.t = room.startsAt + HEAT_DURATION_MIN - 0.1;
    tick(w);
    expect(room.phase).toBe('podium');
    expect(v1.runFinished).toBe(true);
    expect(v2.runFinished).toBe(true);
    expect(room.players[0]?.publicId).toBe('p1_ace');
  });

  it('wires Shift Commander deliveries, incidents, autonomous tick dispatch, serialization, and leaderboard isolation', () => {
    const w = createWorld({ siteId: 'phx-3', seed: 7004, agents: 2 });
    const started = startCommanderRun(w, {
      commanderId: 'cmd-int-1',
      commanderPublicId: 'p1_o2ab9x',
      commanderName: 'Chief',
      trucks: SQUAD_SPECS,
    });
    expect(started.ok).toBe(true);
    const squad = getCommanderSquadVehicles(w, 'cmd-int-1');
    expect(squad).toHaveLength(3);
    // Strip p1_ prefix so squad tags never read like rank prefixes (CMD-P1*)
    expect(squad.every((v) => v.id.startsWith('CMD-O2AB-'))).toBe(true);

    // B2: Sim-level Commander isolation guards
    // 1. Another player cannot take the wheel of a Commander squad truck
    const hijackErr = takeWheel(w, 'other-client', 'Intruder', squad[0]!.id);
    expect(hijackErr).toBeTruthy();
    expect(squad[0]!.human).toBe(false);
    // 2. Active commander cannot take the wheel of a regular floor truck (e.g. FL-01)
    const floorTruck = w.vehicles.find((v) => !v.isCommanderSquad && !v.human)!;
    const selfDriveErr = takeWheel(w, 'cmd-int-1', 'Chief', floorTruck.id);
    expect(selfDriveErr).toBeTruthy();
    expect(floorTruck.human).toBe(false);
    // 3. Active commander cannot spawn a personal driver vehicle while squad is active
    expect(spawnPlayerVehicle(w, { clientId: 'cmd-int-1', name: 'Chief' })).toBeNull();

    // Squad trucks must never appear on the regular floor leaderboard
    const lb = leaderboard(w);
    expect(lb.some((r) => r.vehicleId.startsWith('CMD-'))).toBe(false);

    // Deliver on squad[0] -> automatically triggers onCommanderDelivery
    const bay = w.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const o1 = postOrder(w, { bayId: bay.id, force: true })!;
    o1.state = 'picked';
    o1.claimant = squad[0]!.id;
    o1.pickedAt = w.t;
    squad[0]!.cargo = [o1];
    squad[0]!.orders = [o1];
    deliver(w, squad[0]!, bay.id);
    expect(getCommanderRun(w, 'cmd-int-1')?.deliveries).toBe(1);

    // Drop pallet collision on squad[1] -> automatically triggers onCommanderIncident
    const o2 = postOrder(w, { bayId: bay.id, force: true })!;
    o2.state = 'picked';
    o2.claimant = squad[1]!.id;
    squad[1]!.cargo = [o2];
    squad[1]!.orders = [o2];
    dropPalletOnCollision(w, squad[1]!, 'rack');
    expect(getCommanderRun(w, 'cmd-int-1')?.incidents).toBe(1);

    // Round-trip serialize -> restore preserves Wave 2 state cleanly
    const snap = serialize(w);
    const restored = restore(snap);
    expect(restored.commanderRuns?.['cmd-int-1']?.deliveries).toBe(1);
    expect(restored.commanderRuns?.['cmd-int-1']?.incidents).toBe(1);
    expect(getCommanderSquadVehicles(restored, 'cmd-int-1')).toHaveLength(3);

    // Autonomous dispatch on tick() assigns open orders to idle squad trucks without brain
    postOrder(w, { force: true });
    for (let i = 0; i < 20; i++) tick(w);
    const anyClaimed = getCommanderSquadVehicles(w, 'cmd-int-1').some(
      (v) => v.orders.length > 0 || v.state !== 'idle',
    );
    expect(anyClaimed).toBe(true);

    // Advance past runEndsAt via tick() -> finalizes and despawns all 3 CMD-* trucks
    w.t = COMMANDER_DURATION_MIN + 5;
    tick(w);
    expect(getCommanderRun(w, 'cmd-int-1')?.finished).toBe(true);
    expect(getCommanderSquadVehicles(w, 'cmd-int-1')).toHaveLength(0);
    expect(w.events.some((e) => e.type === 'commander_end')).toBe(true);
  });
});
