import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorld, type SimEvent, type World } from '@warehouse/sim';
import { PrimRecorder, roleToMaterial } from '../src/fpv/boxSink.js';
import { BUBBLE_MS, CALLOUT_MS } from '../src/render/fx.js';
import { INTERP_DELAY_MS } from '../src/render/motion.js';
import { PresentationState } from '../src/render/presentationState.js';
import type { CargoLean, PartRole } from '../src/render/vehicles.js';

function makeWorld(seed = 42): World {
  const world = createWorld({ seed, siteId: 'den-1' });
  world.t = 12.5;
  world.shiftTime = 12.5;
  return world;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PresentationState clock-safety and world immutability', () => {
  it('step() never mutates world.t, world.shiftTime, world.vehicles, or world.orders', () => {
    const world = makeWorld(42);
    const v0 = world.vehicles[0]!;
    const v1 = world.vehicles[1]!;

    // Exercise cargo whip, braking skids, boost dust, and dock rig exhaust paths during step().
    v0.human = true;
    v0.state = 'driven';
    v0.px = 10;
    v0.py = 5;
    v0.angle = 0;
    v0.fork = 0.6;
    v0.braking = true;
    v0.speedNow = 5.5;
    v0.input = { up: true, down: false, left: false, right: false, boost: true };
    v0.cargo = [
      { id: 901, p0: false, bay: 'E1', value: 12, due: 40, slot: { ax: 4, ay: 4 }, weight: 1 } as never,
      { id: 902, p0: true, bay: 'E1', value: 18, due: 30, slot: { ax: 4, ay: 5 }, weight: 1 } as never,
    ];
    v1.px = 14;
    v1.py = 8;
    v1.angle = 0.3;
    v1.fork = 0.2;

    const firstBay = world.bays.find((b) => b.id !== 'RET');
    if (firstBay) firstBay.departUntil = world.t + 2;

    const snapT = world.t;
    const snapShiftTime = world.shiftTime;
    const snapVehicles = JSON.stringify(world.vehicles);
    const snapOrders = JSON.stringify(world.orders);

    // Deep-freeze world subtrees so any accidental write throws immediately in strict mode.
    deepFreeze(world.vehicles);
    deepFreeze(world.orders);
    Object.freeze(world);

    const pres = new PresentationState({ reducedMotion: false });
    for (let i = 0; i < 15; i++) {
      const nowMs = 1000 + i * 32;
      const myPose = { x: 10 + i * 0.14, y: 5 + Math.sin(i * 0.25) * 0.15, a: i * 0.08 };
      pres.step(world, { myVid: v0.id, myPose }, nowMs);
    }

    expect(world.t).toBe(snapT);
    expect(world.shiftTime).toBe(snapShiftTime);
    expect(JSON.stringify(world.vehicles)).toBe(snapVehicles);
    expect(JSON.stringify(world.orders)).toBe(snapOrders);
    // Confirm visual subsystems actually produced output without touching world state.
    expect(pres.particles.particleCount + pres.particles.skidCount).toBeGreaterThan(0);
    expect(pres.liveLean?.tiers.some((offset) => Math.abs(offset) > 0)).toBe(true);
  });

  it('step() and onSimEvent() never read Date.now() or performance.now()', () => {
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('PresentationState must not call Date.now()');
    });
    const perfSpy =
      typeof globalThis.performance?.now === 'function'
        ? vi.spyOn(globalThis.performance, 'now').mockImplementation(() => {
            throw new Error('PresentationState must not call performance.now()');
          })
        : null;

    const world = makeWorld(7);
    const myV = world.vehicles[0]!;
    const pres = new PresentationState({ reducedMotion: false });

    pres.step(world, { myVid: myV.id, myPose: { x: myV.px, y: myV.py, a: myV.angle } }, 5000);
    pres.onSimEvent(
      { t: world.t, type: 'fare', text: '+10', vid: myV.id, pts: 10, rating: 'speedy', combo: 2 },
      world,
      myV.id,
      5016,
    );
    pres.step(world, { myVid: myV.id, myPose: { x: myV.px + 0.1, y: myV.py, a: myV.angle } }, 5032);

    expect(dateSpy).not.toHaveBeenCalled();
    if (perfSpy) expect(perfSpy).not.toHaveBeenCalled();
  });
});

describe('PresentationState shared continuity across renderers', () => {
  it('stepping with identical nowMs preserves SimClock monotonicity, PoseTracker samples, WheelOdometer, particles, and callouts/bubbles without cold-start reset', () => {
    const world = makeWorld(19);
    const myV = world.vehicles[0]!;
    const rivalV = world.vehicles[1]!;

    myV.human = true;
    myV.state = 'driven';
    myV.px = 8;
    myV.py = 4;
    myV.angle = 0;

    rivalV.human = false;
    rivalV.px = 20;
    rivalV.py = 10;
    rivalV.angle = 0;

    const pres = new PresentationState({ reducedMotion: false });
    let prevSmoothT = -Infinity;

    // Warm up over 6 ticks (600 ms > INTERP_DELAY_MS) so PoseTracker, SimClock, and WheelOdometer
    // all have multi-sample history.
    let myPose = { x: 8, y: 4, a: 0 };
    for (let k = 0; k < 6; k++) {
      const nowMs = 1000 + k * 100;
      world.t = 10 + k * 0.1;
      rivalV.px = 20 + k * 0.5;
      myPose = { x: 8 + k * 0.35, y: 4 + k * 0.08, a: k * 0.09 };
      const frame = pres.step(world, { myVid: myV.id, myPose }, nowMs);
      expect(frame.smoothT).toBeGreaterThanOrEqual(prevSmoothT);
      prevSmoothT = frame.smoothT;
    }

    // Queue an active callout, rival speech bubble, and particle burst.
    const eventNow = 1520;
    pres.onSimEvent(
      { t: world.t, type: 'fare', text: 'Delivered', vid: myV.id, pts: 15, rating: 'speedy', combo: 2 },
      world,
      myV.id,
      eventNow,
    );
    pres.onSimEvent(
      {
        t: world.t,
        type: 'rival_snipe',
        text: 'Sniped #42',
        vid: myV.id,
        rival: rivalV.id,
        orderId: 42,
        reason: 'Closer to Aisle B',
      },
      world,
      myV.id,
      eventNow,
    );

    // Advance one shared frame at nowMs = 1550 (first renderer pass).
    const stepNow = 1550;
    const f1 = pres.step(world, { myVid: myV.id, myPose }, stepNow);

    // Verify accumulated history before duplicate same-timestamp call:
    // PoseTracker should render rival behind raw rivalV.px due to INTERP_DELAY_MS playout buffer.
    const rivalPose1 = f1.poses.get(rivalV.id)!;
    expect(rivalPose1.x).toBeGreaterThan(20);
    expect(rivalPose1.x).toBeLessThan(rivalV.px);
    const wheel1 = f1.wheelMotion.get(myV.id)!;
    expect(wheel1.travel).toBeGreaterThan(1);
    expect(Math.abs(wheel1.steer)).toBeGreaterThan(0);
    expect(f1.callouts).toHaveLength(2);
    expect(f1.bubbles).toHaveLength(1);
    expect(f1.particles.length).toBeGreaterThan(0);
    const firstParticleAge = f1.particles[0]!.ageMs;

    // Second renderer calls step() with the exact same nowMs (shared presentation continuity).
    const f2 = pres.step(world, { myVid: myV.id, myPose }, stepNow);

    expect(f2.dtMs).toBe(0);
    expect(f2.smoothT).toBe(f1.smoothT);
    expect(f2.poses.get(rivalV.id)).toEqual(rivalPose1);
    expect(f2.poses.get(myV.id)).toEqual(f1.poses.get(myV.id));
    expect(f2.wheelMotion.get(myV.id)).toEqual(wheel1);
    expect(f2.callouts).toHaveLength(2);
    expect(f2.bubbles).toHaveLength(1);
    expect(f2.particles).toHaveLength(f1.particles.length);
    expect(f2.particles[0]!.ageMs).toBe(firstParticleAge);

    // Deduplicating identical callout pushed again at the same timestamp preserves list.
    pres.pushCallout(f2.callouts[0]!, eventNow);
    expect(pres.callouts).toHaveLength(2);

    // Even if an out-of-order timestamp slightly earlier than stepNow arrives, SimClock stays monotonic.
    const fBack = pres.step(world, { myVid: myV.id, myPose }, stepNow - 10);
    expect(fBack.smoothT).toBeGreaterThanOrEqual(f2.smoothT);

    // Stepping forward resumes smoothly from buffered PoseTracker samples & odometer travel.
    const nextNow = stepNow + 50;
    const nextPose = { x: myPose.x + 0.18, y: myPose.y + 0.04, a: myPose.a + 0.04 };
    const f3 = pres.step(world, { myVid: myV.id, myPose: nextPose }, nextNow);
    expect(f3.smoothT).toBeGreaterThanOrEqual(fBack.smoothT);
    expect(f3.poses.get(rivalV.id)!.x).toBeGreaterThan(rivalPose1.x);
    expect(f3.poses.get(rivalV.id)!.x).toBeLessThan(rivalV.px + 0.001);
    expect(f3.wheelMotion.get(myV.id)!.travel).toBeGreaterThan(wheel1.travel);
    // Sanity check that playout buffer wasn't bypassed.
    expect(INTERP_DELAY_MS).toBeGreaterThan(0);
  });

  it('preserves explicit Floor Trials cargoLean verbatim for myVid', () => {
    const world = makeWorld(5);
    const myV = world.vehicles[0]!;
    const explicitLean: CargoLean = { tiers: [0, 0.12, 0.28], warn: 0.7 };
    const pres = new PresentationState({ reducedMotion: false });
    const frame = pres.step(
      world,
      { myVid: myV.id, myPose: { x: 5, y: 5, a: 0 }, cargoLean: explicitLean },
      1000,
    );
    expect(frame.liveLean).toBe(explicitLean);
    expect(frame.cargoLean.get(myV.id)).toBe(explicitLean);
  });
});

describe('PresentationState.onSimEvent routing and FX gating', () => {
  it('routes callouts, rival speech bubbles, and particle burst kinds accurately', () => {
    const world = makeWorld(101);
    const myV = world.vehicles[0]!;
    const rivalV = world.vehicles[1]!;
    myV.px = 12;
    myV.py = 7;
    myV.fork = 0.7;

    // Normal fare (combo=1) -> delivery burst (spark) + info callout.
    const presDelivery = new PresentationState({ reducedMotion: false });
    presDelivery.onSimEvent(
      { t: 10, type: 'fare', text: 'Done', vid: myV.id, pts: 10, rating: 'normal', combo: 1 },
      world,
      myV.id,
      1000,
    );
    expect(presDelivery.callouts).toHaveLength(1);
    expect(presDelivery.callouts[0]).toMatchObject({ text: '+10 NORMAL', tone: 'info', born: 1000 });
    expect(presDelivery.particles.particleCount).toBeGreaterThan(0);
    expect(presDelivery.particles.particles.every((p) => p.kind === 'spark')).toBe(true);

    // Speedy / combo fare -> combo burst (confetti) + breakdown callout.
    const presCombo = new PresentationState({ reducedMotion: false });
    presCombo.onSimEvent(
      {
        t: 10,
        type: 'fare',
        text: 'Done',
        vid: myV.id,
        pts: 18,
        base: 8,
        rating: 'speedy',
        ratingMul: 1.5,
        combo: 1.5,
      },
      world,
      myV.id,
      1000,
    );
    expect(presCombo.callouts[0]).toMatchObject({
      text: '8 → ×1.5 Speedy → ×1.5 combo = 18',
      tone: 'good',
    });
    expect(presCombo.particles.particleCount).toBeGreaterThan(0);
    expect(presCombo.particles.particles.every((p) => p.kind === 'confetti')).toBe(true);

    // trailer_closer & precision_stop -> combo burst (confetti) + good callout.
    const presStop = new PresentationState({ reducedMotion: false });
    presStop.onSimEvent(
      { t: 10, type: 'precision_stop', text: 'Stop', vid: myV.id },
      world,
      myV.id,
      1000,
    );
    expect(presStop.callouts[0]).toMatchObject({ text: 'CRAZY STOP!', tone: 'good' });
    expect(presStop.particles.particles.every((p) => p.kind === 'confetti')).toBe(true);

    const presCloser = new PresentationState({ reducedMotion: false });
    presCloser.onSimEvent(
      { t: 10, type: 'trailer_closer', text: 'Closed', vid: myV.id, pts: 5 },
      world,
      myV.id,
      1000,
    );
    expect(presCloser.callouts[0]).toMatchObject({ text: 'TRAILER CLOSED +5', tone: 'good' });
    expect(presCloser.particles.particles.every((p) => p.kind === 'confetti')).toBe(true);

    // rack_lift perfect vs non-perfect.
    const presLift = new PresentationState({ reducedMotion: false });
    presLift.onSimEvent(
      { t: 10, type: 'rack_lift', text: 'Clean lift', vid: myV.id, grade: 'clean' },
      world,
      myV.id,
      1000,
    );
    expect(presLift.particles.particleCount).toBe(0);
    presLift.onSimEvent(
      { t: 10, type: 'rack_lift', text: 'Perfect lift', vid: myV.id, grade: 'perfect' },
      world,
      myV.id,
      1010,
    );
    expect(presLift.particles.particleCount).toBeGreaterThan(0);
    expect(presLift.particles.particles.every((p) => p.kind === 'spark')).toBe(true);

    // hazard / spill / incident -> spill burst (splash) + bad callout.
    const presHazard = new PresentationState({ reducedMotion: false });
    presHazard.onSimEvent(
      { t: 10, type: 'hazard', text: 'Oil slick', vid: myV.id },
      world,
      myV.id,
      1000,
    );
    expect(presHazard.callouts[0]).toMatchObject({ text: 'SKID!', tone: 'bad' });
    expect(presHazard.particles.particles.every((p) => p.kind === 'splash')).toBe(true);

    const presIncident = new PresentationState({ reducedMotion: false });
    presIncident.onSimEvent(
      { t: 10, type: 'incident', text: 'Collision', vid: myV.id },
      world,
      myV.id,
      1000,
    );
    expect(presIncident.callouts[0]).toMatchObject({ text: 'CRASH!', tone: 'bad' });
    expect(presIncident.particles.particles.every((p) => p.kind === 'splash')).toBe(true);

    // rival_snipe & rival_taunt -> callout + rival speech bubble; poach -> callout via myKey.
    const presSocial = new PresentationState({ reducedMotion: false });
    presSocial.onSimEvent(
      {
        t: 10,
        type: 'rival_snipe',
        text: 'Rival took #9',
        vid: myV.id,
        rival: rivalV.id,
        orderId: 9,
        reason: 'Grabbed nearest pallet',
      },
      world,
      myV.id,
      1000,
    );
    expect(presSocial.callouts[0]).toMatchObject({ text: `${rivalV.id} SNIPED #9`, tone: 'bad' });
    expect(presSocial.bubbles).toEqual([
      { vid: rivalV.id, text: '“Grabbed nearest pallet”', born: 1000 },
    ]);

    presSocial.onSimEvent(
      {
        t: 10.1,
        type: 'poach',
        text: 'Poached',
        vid: rivalV.id,
        cardId: 'card-1',
        owner: 'my-client-key',
      },
      world,
      myV.id,
      1100,
      'my-client-key',
    );
    expect(presSocial.callouts[1]).toMatchObject({ text: 'CONTRACT POACHED!', tone: 'bad' });

    // Callout expires after CALLOUT_MS; bubble stays until BUBBLE_MS then expires.
    const midFrame = presSocial.step(world, { myVid: myV.id }, 1100 + CALLOUT_MS);
    expect(midFrame.callouts).toHaveLength(0);
    expect(midFrame.bubbles).toHaveLength(1);
    const lateFrame = presSocial.step(world, { myVid: myV.id }, 1000 + BUBBLE_MS);
    expect(lateFrame.bubbles).toHaveLength(0);
  });

  it('suppresses particle bursts under reducedMotion=true or visualFx=false while preserving callouts and bubbles', () => {
    const world = makeWorld(102);
    const myV = world.vehicles[0]!;
    const rivalV = world.vehicles[1]!;

    const events: SimEvent[] = [
      { t: 10, type: 'fare', text: 'Done', vid: myV.id, pts: 20, rating: 'speedy', combo: 3 },
      { t: 10, type: 'rack_lift', text: 'Perfect', vid: myV.id, grade: 'perfect' },
      { t: 10, type: 'hazard', text: 'Skid', vid: myV.id },
      {
        t: 10,
        type: 'rival_taunt',
        text: 'Gotcha',
        vid: myV.id,
        rival: rivalV.id,
        theirs: 3,
        mine: 1,
        reason: 'Too slow',
      },
    ];

    // Case 1: reducedMotion = true
    const presRM = new PresentationState({ reducedMotion: true, visualSettings: { visualFx: true } });
    for (let i = 0; i < events.length; i++) {
      presRM.onSimEvent(events[i]!, world, myV.id, 1000 + i * 20);
    }
    expect(presRM.particles.particleCount).toBe(0);
    expect(presRM.callouts.length).toBeGreaterThan(0);
    expect(presRM.bubbles).toHaveLength(1);
    const rmFrame = presRM.step(world, { myVid: myV.id, myPose: { x: 10, y: 5, a: 0 } }, 1100);
    expect(rmFrame.particles).toHaveLength(0);
    expect(rmFrame.wheelMotion.size).toBe(0);
    expect(rmFrame.cargoLean.size).toBe(0);

    // Case 2: visualFx = false (reducedMotion = false)
    const presNoFx = new PresentationState({
      reducedMotion: false,
      visualSettings: { visualFx: false },
    });
    for (let i = 0; i < events.length; i++) {
      presNoFx.onSimEvent(events[i]!, world, myV.id, 2000 + i * 20);
    }
    expect(presNoFx.particles.particleCount).toBe(0);
    expect(presNoFx.callouts.length).toBeGreaterThan(0);
    expect(presNoFx.bubbles).toHaveLength(1);
    const noFxFrame = presNoFx.step(world, { myVid: myV.id, myPose: { x: 10, y: 5, a: 0 } }, 2100);
    expect(noFxFrame.particles).toHaveLength(0);
    expect(noFxFrame.cargoLean.size).toBe(0);
    // Wheel motion still tracks when reducedMotion is false.
    expect(noFxFrame.wheelMotion.has(myV.id)).toBe(true);
  });
});

describe('fpv/boxSink roleToMaterial', () => {
  it('maps semantic PartRoles onto matte, metal, emissive, and satin PBR finish buckets', () => {
    const matteRoles: PartRole[] = ['wheel', 'cargo'];
    for (const role of matteRoles) {
      expect(roleToMaterial(role)).toBe('matte');
    }

    const metalRoles: PartRole[] = ['mast', 'mastTie', 'liftCylinder', 'fork', 'forkTip', 'hub'];
    for (const role of metalRoles) {
      expect(roleToMaterial(role)).toBe('metal');
    }

    const emissiveRoles: PartRole[] = ['light', 'beacon', 'brake', 'sensor'];
    for (const role of emissiveRoles) {
      expect(roleToMaterial(role)).toBe('emissive');
    }

    const satinRoles: PartRole[] = [
      'body',
      'chassis',
      'trim',
      'counterweight',
      'bumper',
      'seat',
      'console',
      'guardPost',
      'guardRoof',
      'backrest',
      'leg',
      'skirt',
      'lug',
    ];
    for (const role of satinRoles) {
      expect(roleToMaterial(role)).toBe('satin');
    }
    expect(roleToMaterial(undefined)).toBe('satin');
  });

  it('stamps the resolved material finish onto recorded PrimRecorder primitives', () => {
    const rec = new PrimRecorder();
    rec.material = roleToMaterial('wheel');
    rec.axleWheel(1, 2, 0.25, 0.1, 0, 0.125, '#111827');
    rec.material = roleToMaterial('mast');
    rec.oBox(1, 2, 0.1, 0.2, 0, 0, 20, '#64748B');
    rec.material = roleToMaterial('beacon');
    rec.cyl(1, 2, 0.08, 22, 4, '#F59E0B');
    rec.material = roleToMaterial('body');
    rec.aaBox(0, 0, 1, 1, 0, 10, '#FACC15');

    expect(rec.prims.map((p) => p.material)).toEqual(['matte', 'metal', 'emissive', 'satin']);
  });
});
