import { describe, expect, it } from 'vitest';
import { getCosmeticItem } from '@warehouse/protocol';
import { createWorld, type Vehicle } from '@warehouse/sim';
import { roleToMaterial } from '../../src/fpv/boxSink.js';
import { LiveStackWhip } from '../../src/render/liveWhip.js';
import {
  evalLiveTumble,
  LIVE_BOUNCE_MS,
  LIVE_TUMBLE_MS,
  PALLET_TWEEN_MS,
  PresentationState,
} from '../../src/render/presentationState.js';
import { cargoPrims, drawCargoItem } from '../../src/render/scenery.js';
import {
  DOCK_LAMP_LOCKED,
  DOCK_LAMP_OPEN,
  DOCK_SWAP_MIN,
  dockDoorParts,
  evalDockDoorState,
  isBayWindowOpen,
} from '../../src/render/trucks.js';
import { modelOf, vehicleParts } from '../../src/render/vehicles.js';

function makeVehicle(overrides: Partial<Vehicle> = {}): Vehicle {
  return {
    id: 'FL-TEST',
    type: 'counterbalance',
    strategy: 'Steady',
    human: true,
    extra: false,
    px: 10,
    py: 10,
    angle: 0,
    tile: { x: 10, y: 10 },
    moveTo: null,
    path: [],
    state: 'driven',
    orders: [],
    cargo: [],
    battery: 100,
    fork: 0,
    forkTarget: 0,
    timer: 0,
    wait: 0,
    waitKey: null,
    waitRespect: false,
    stunnedUntil: 0,
    idleSince: 0,
    energySince: 0,
    deliveries: 0,
    incidents: 0,
    nearMisses: 0,
    chargerIdx: 0,
    speedNow: 2,
    braking: false,
    humanCharging: false,
    msg: '',
    driver: 'Tester',
    input: { up: false, down: false, left: false, right: false, boost: false },
    sPts: 0,
    sShipped: 0,
    runMode: 'free',
    runStartedAt: null,
    runEndsAt: null,
    runGraceUntil: null,
    runPts: 0,
    runDeliveries: 0,
    runOnTime: 0,
    runIncidents: 0,
    streak: 0,
    bestStreak: 0,
    runFinished: false,
    hzSeen: new Set<number>(),
    hold: null,
    pushing: null,
    skidRolled: false,
    bank: 0,
    aiValue: 0,
    lastTot: 0,
    tactics: {
      batchMax: 2,
      chargeAt: 25,
      p0Weight: 2,
      nearWeight: 1,
      handoff: true,
    } as never,
    brainError: null,
    lastDecision: null,
    lastTacticsReqAt: 0,
    target: null,
    ...overrides,
  };
}

describe('Wave 1 Seated Operators, Cosmetics, and Chassis Silhouettes', () => {
  it('adds a 3-box stylized seated operator on counterbalance/reach/turret forklifts (not AGV) that leans into turns', () => {
    const pose = { x: 10, y: 10, a: 0 };
    expect(roleToMaterial('operator')).toBe('satin');

    for (const type of ['counterbalance', 'reach', 'turret'] as const) {
      const v = makeVehicle({
        type,
        cosmetics: { livery: 'standard', hat: 'gold_foreman', beacon: 'amber', horn: 'beep' },
      });
      const straight = vehicleParts(v, pose, 0, 'den-1', true, 0, {
        motion: { travel: 0, steer: 0, pitch: 0 },
      }).filter((p) => p.role === 'operator');
      const turning = vehicleParts(v, pose, 0, 'den-1', true, 0, {
        motion: { travel: 0, steer: 0.5, pitch: 0 },
      }).filter((p) => p.role === 'operator');

      expect(straight).toHaveLength(3);
      expect(straight.some((p) => p.hex.toLowerCase() === getCosmeticItem('hat', 'gold_foreman')?.hex?.toLowerCase())).toBe(true);
      // Turning shifts operator subtly laterally.
      expect(turning.some((p, i) => Math.abs(p.cy - straight[i]!.cy) > 0.01)).toBe(true);
    }

    // Autonomous AGV has no seated operator.
    const agvOps = vehicleParts(makeVehicle({ type: 'agv' }), pose, 0).filter(
      (p) => p.role === 'operator',
    );
    expect(agvOps).toHaveLength(0);
  });

  it('applies cosmetic livery & beacon hexes with graceful fallback and differentiates speedster vs reach chassis', () => {
    const pose = { x: 10, y: 10, a: 0 };
    const alpineHex = getCosmeticItem('livery', 'alpine_chrome')!.hex!;
    const cyanHex = getCosmeticItem('beacon', 'cyan_pulse')!.hex!;

    const styled = makeVehicle({
      chassis: 'speedster',
      cosmetics: { livery: 'alpine_chrome', hat: 'cobalt', beacon: 'cyan_pulse', horn: 'airhorn' },
    });
    const parts = vehicleParts(styled, pose, 0, 'den-1');
    const cw = parts.find((p) => p.role === 'counterweight');
    const beacon = parts.find((p) => p.role === 'beacon');
    expect(cw?.hex).toBe(alpineHex);
    expect(beacon?.hex).toBe(cyanHex);

    // Speedster emits racing trim & rear spoiler bar even when server aligns speedster -> turret type.
    const plain = makeVehicle({ chassis: 'counterbalance' });
    const speedsterTrims = parts.filter((p) => p.role === 'trim');
    const plainTrims = vehicleParts(plain, pose, 0, 'den-1').filter((p) => p.role === 'trim');
    expect(speedsterTrims.length).toBeGreaterThan(plainTrims.length);
    expect(modelOf('turret', 'speedster')).toBe('counterbalance');
    const turretSpeedsterTrims = vehicleParts(
      makeVehicle({ type: 'turret', chassis: 'speedster' }),
      pose,
      0,
      'den-1',
    ).filter((p) => p.role === 'trim');
    expect(turretSpeedsterTrims.length).toBeGreaterThan(plainTrims.length);

    // Reach chassis switches silhouette to narrow reach model (straddle legs present).
    expect(modelOf('counterbalance', 'reach')).toBe('reach');
    const reachParts = vehicleParts(makeVehicle({ type: 'counterbalance', chassis: 'reach' }), pose, 0);
    expect(reachParts.some((p) => p.role === 'leg')).toBe(true);

    // Unknown/unset cosmetics fall back cleanly to default amber beacon & team color.
    const unknownParts = vehicleParts(
      makeVehicle({
        cosmetics: { livery: 'nonexistent', hat: 'nonexistent', beacon: 'nonexistent', horn: 'beep' },
      }),
      pose,
      0,
    );
    expect(unknownParts.find((p) => p.role === 'beacon')?.hex).toBe('#FBBF24');
  });
});

describe('Wave 1 Cargo Trait Visual Differentiation', () => {
  const baseOrder = { id: 42, p0: false, isTransfer: false };

  it('differentiates fragile, heavy, perishable (freshness-responsive), and hazmat cargo while preserving standard', () => {
    const std = cargoPrims(baseOrder, 'den-1');
    const stdExplicit = cargoPrims({ ...baseOrder, trait: 'standard' }, 'den-1');
    expect(stdExplicit).toEqual(std);

    const fragile = cargoPrims({ ...baseOrder, trait: 'fragile' }, 'den-1');
    expect(fragile.prims.length).toBeGreaterThan(std.prims.length);
    const glassPanels = fragile.prims.filter((p) => p.alpha !== undefined && p.alpha < 1);
    expect(glassPanels.length).toBeGreaterThanOrEqual(5);
    expect(glassPanels.some((p) => p.hex === '#67E8F9')).toBe(true);

    const heavy = cargoPrims({ ...baseOrder, trait: 'heavy' }, 'den-1');
    expect(heavy.prims.length).toBeGreaterThan(std.prims.length);
    expect(heavy.prims.some((p) => p.hex === '#1E293B')).toBe(true);
    expect(heavy.prims.some((p) => p.hex === '#0F172A')).toBe(true);

    const freshPerishable = cargoPrims({ ...baseOrder, trait: 'perishable', freshness: 1.0 }, 'den-1');
    const stalePerishable = cargoPrims({ ...baseOrder, trait: 'perishable', freshness: 0.1 }, 'den-1');
    expect(freshPerishable.prims.length).toBe(stalePerishable.prims.length);
    expect(freshPerishable.prims.some((p) => p.hex.toLowerCase() === '#10b981')).toBe(true);
    expect(freshPerishable.prims.map((p) => p.hex)).not.toEqual(stalePerishable.prims.map((p) => p.hex));

    const hazmat = cargoPrims({ ...baseOrder, trait: 'hazmat' }, 'den-1');
    expect(hazmat.prims.some((p) => p.hex === '#FACC15')).toBe(true);
    expect(hazmat.prims.some((p) => p.hex === '#111827')).toBe(true);

    // drawCargoItem modulates alphaMul cleanly for fragile glass panels on PrimRecorder-like painters.
    const alphas: number[] = [];
    const fakeRec: any = {
      alphaMul: 1,
      aaBox: () => alphas.push(fakeRec.alphaMul),
      cyl: () => alphas.push(fakeRec.alphaMul),
    };
    drawCargoItem(fakeRec, 5, 5, 0, { ...baseOrder, trait: 'fragile' }, 'den-1');
    expect(alphas.some((a) => a < 0.7)).toBe(true);
    expect(fakeRec.alphaMul).toBe(1);
  });
});

describe('Wave 1 Animated Roll-Up Dock Doors & Bay Windows', () => {
  it('evaluates one-shot and periodic bay windows cleanly', () => {
    expect(isBayWindowOpen(undefined, 10)).toBe(true);
    expect(isBayWindowOpen({ openAt: 5, closesAt: 15 }, 4.9)).toBe(false);
    expect(isBayWindowOpen({ openAt: 5, closesAt: 15 }, 10)).toBe(true);
    expect(isBayWindowOpen({ openAt: 5, closesAt: 15 }, 15.1)).toBe(false);
    // Periodic window: period 10, open 4, offset 0 -> open in [0,4), closed in [4,10)
    expect(isBayWindowOpen({ period: 10, open: 4, offset: 0 }, 2)).toBe(true);
    expect(isBayWindowOpen({ period: 10, open: 4, offset: 0 }, 6)).toBe(false);
    expect(isBayWindowOpen({ period: 10, open: 4, offset: 0 }, 12)).toBe(true);
    // Asymmetric offset matches sim `(t + offset) % period < open`
    expect(isBayWindowOpen({ period: 10, open: 4, offset: 3 }, 2)).toBe(false);
    expect(isBayWindowOpen({ period: 10, open: 4, offset: 3 }, 8)).toBe(true);
  });

  it('rolls east doors shut during departUntil swaps & closed windows with red/green emissive dock-lock lamps', () => {
    const openState = evalDockDoorState({ t: 10, departUntil: 0 });
    expect(openState).toEqual({ openness: 1, locked: false, lampHex: DOCK_LAMP_OPEN });

    // Mid-swap: rolled fully shut, red dock-lock lamp
    const midSwap = evalDockDoorState({ t: 10 - DOCK_SWAP_MIN * 0.5, departUntil: 10 });
    expect(midSwap.openness).toBe(0);
    expect(midSwap.locked).toBe(true);
    expect(midSwap.lampHex).toBe(DOCK_LAMP_LOCKED);

    // Closed bay window forces door shut & red lamp
    const closedWin = evalDockDoorState({ t: 6, bayWindow: { period: 10, open: 4 } });
    expect(closedWin.openness).toBe(0);
    expect(closedWin.lampHex).toBe(DOCK_LAMP_LOCKED);

    // West dock opens when pallets are waiting, closes when empty
    expect(evalDockDoorState({ t: 10, isWestDock: true, waitingPallets: 2 }).lampHex).toBe(DOCK_LAMP_OPEN);
    expect(evalDockDoorState({ t: 10, isWestDock: true, waitingPallets: 0 }).lampHex).toBe(DOCK_LAMP_LOCKED);

    // Geometry: shut door has significantly more slats reaching z0=0 and carries an emissive lamp.
    const openParts = dockDoorParts(40, 8.5, 1, openState);
    const shutParts = dockDoorParts(40, 8.5, 1, midSwap);
    expect(shutParts.length).toBeGreaterThan(openParts.length);
    expect(shutParts.some((b) => b.z0 === 0 && b.hex === '#FACC15')).toBe(true);
    expect(openParts.find((b) => b.material === 'emissive')?.hex).toBe(DOCK_LAMP_OPEN);
    expect(shutParts.find((b) => b.material === 'emissive')?.hex).toBe(DOCK_LAMP_LOCKED);
  });
});

describe('Wave 1 Live Juice: Server Sway, 160ms Tweens, Impact Shake, Hitstop, 3D Tumbles & Ambient FX', () => {
  it('honors authoritative server v.sway and v.swayWarn in LiveStackWhip and PresentationState', () => {
    const whip = new LiveStackWhip();
    const lean = whip.update('H1', { x: 10, y: 10, a: 0 }, 2, 1000, {
      serverSway: 0.85,
      serverSwayWarn: 0.75,
    });
    expect(lean.tiers[2]).toBeGreaterThan(0.1);
    expect(lean.warn).toBeCloseTo(0.75, 6);

    const world = createWorld({ seed: 7, siteId: 'den-1' });
    const me = world.vehicles[0]!;
    me.human = true;
    me.cargo = [
      { id: 1, p0: false, bay: 'E1', value: 10, due: 50, slot: { ax: 5, ay: 5 } } as never,
      { id: 2, p0: true, bay: 'E1', value: 15, due: 40, slot: { ax: 5, ay: 6 } } as never,
    ];
    me.sway = -0.9;
    me.swayWarn = 0.88;

    const pres = new PresentationState({ reducedMotion: false });
    const frame = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1000);
    expect(frame.liveLean?.warn).toBeCloseTo(0.88, 6);
    expect(frame.liveLean?.tiers[2]).toBeLessThan(-0.1);
  });

  it('runs 160ms pickup/drop tweens, live impact shake, hitstop, 3D crash tumbles, and ambient particles (all skipped under reducedMotion)', () => {
    const world = createWorld({ seed: 13, siteId: 'phx-3' });
    const me = world.vehicles[0]!;
    me.human = true;
    me.cargo = [];

    const pres = new PresentationState({ reducedMotion: false });
    // Frame 0: empty
    pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1000);

    // Pick up pallet -> 160ms pick tween starts and settles after PALLET_TWEEN_MS
    const order = { id: 501, p0: false, bay: 'E1', value: 10, due: 50, slot: { ax: 5, ay: 5 } } as never;
    me.cargo = [order];
    const fPick = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1040);
    expect(fPick.palletTweens?.get(me.id)?.kind).toBe('pick');

    const fMid = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1120);
    expect(fMid.palletTweens?.get(me.id)?.t).toBeGreaterThan(0.5);
    expect(fMid.palletTweens?.get(me.id)?.t).toBeLessThan(1);

    const fDone = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1040 + PALLET_TWEEN_MS + 10);
    expect(fDone.palletTweens?.has(me.id)).toBe(false);

    // Crash incident -> directional shake + hitstop + cargo drop spawns 3D tumbling pallet!
    pres.onSimEvent({ t: world.t, type: 'incident', text: 'Crash', vid: me.id }, world, me.id, 1300);
    me.stunnedUntil = world.t + 2;
    me.cargo = [];
    const fCrash = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1316);
    expect(fCrash.hitstopActive).toBe(true);
    expect(Math.hypot(fCrash.shakeOffset!.x, fCrash.shakeOffset!.y)).toBeGreaterThan(0.5);
    expect(fCrash.tumbles?.length).toBe(1);
    expect(fCrash.hiddenTumbleOrderIds?.has(501)).toBe(true);

    // Pure evalLiveTumble completes cleanly after flight + bounce
    const sampleDone = evalLiveTumble(
      {
        orderId: 501,
        order: { id: 501, p0: false },
        from: { x: 10, y: 10, z: 10 },
        to: { x: 11, y: 10 },
        angle: 0,
        side: 1,
        startMs: 1316,
      },
      1316 + LIVE_TUMBLE_MS + LIVE_BOUNCE_MS + 10,
    );
    expect(sampleDone.done).toBe(true);

    // Ambient particles emit over time when visualFx=true and reducedMotion=false
    let maxParticles = 0;
    for (let ms = 1400; ms <= 2500; ms += 50) {
      const f = pres.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, ms);
      maxParticles = Math.max(maxParticles, f.particles.length);
    }
    expect(maxParticles).toBeGreaterThan(0);

    // Wave 1 buzzer_beater, crisis_start, and honk trigger shake/hitstop/particle feedback cleanly
    const presWave1 = new PresentationState({ reducedMotion: false });
    presWave1.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1000);
    presWave1.onSimEvent({ t: world.t, type: 'buzzer_beater', text: 'Buzzer beater!', vid: me.id }, world, me.id, 1020);
    const fBuzzer = presWave1.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1030);
    expect(fBuzzer.hitstopActive).toBe(true);
    expect(Math.hypot(fBuzzer.shakeOffset!.x, fBuzzer.shakeOffset!.y)).toBeGreaterThan(0.5);
    expect(fBuzzer.particles.length).toBeGreaterThan(0);

    presWave1.onSimEvent({ t: world.t, type: 'honk', text: 'Honk!', vid: me.id, horn: 'airhorn' }, world, me.id, 1500);
    const fHonk = presWave1.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1510);
    expect(fHonk.particles.length).toBeGreaterThan(0);

    const presCrisis = new PresentationState({ reducedMotion: false });
    presCrisis.onSimEvent({ t: world.t, type: 'crisis_start', text: 'Brownout!' }, world, me.id, 2000);
    expect(Math.hypot(presCrisis.shakeOffset(2010).x, presCrisis.shakeOffset(2010).y)).toBeGreaterThan(0.5);

    // reducedMotion suppresses shake, hitstop, tweens, tumbles, and ambient particles completely.
    const presRM = new PresentationState({ reducedMotion: true });
    presRM.onSimEvent({ t: world.t, type: 'incident', text: 'Crash', vid: me.id }, world, me.id, 1000);
    const fRM = presRM.step(world, { myVid: me.id, myPose: { x: me.px, y: me.py, a: me.angle } }, 1016);
    expect(fRM.hitstopActive).toBe(false);
    expect(fRM.shakeOffset).toEqual({ x: 0, y: 0 });
    expect(fRM.tumbles).toHaveLength(0);
    expect(fRM.palletTweens?.size).toBe(0);
    expect(fRM.particles).toHaveLength(0);
  });
});
