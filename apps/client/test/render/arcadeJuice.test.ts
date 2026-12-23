import { describe, expect, it } from 'vitest';
import {
  createWorld,
  spawnHazard,
  spawnPlayerVehicle,
  stepHuman,
  triggerHydroplane,
  type SimEvent,
  type Vehicle,
} from '@warehouse/sim';
import { eventCue } from '../../src/audio/audioParams.js';
import { calloutFor } from '../../src/render/fx.js';
import { MAX_PARTICLES, ParticleSystem } from '../../src/render/particles.js';
import { PresentationState } from '../../src/render/presentationState.js';
import { vehicleParts } from '../../src/render/vehicles.js';
import { MAX_ROLL, MAX_SUSPENSION_Z, WheelOdometer } from '../../src/render/wheels.js';
import { puddleTintForSite } from '../../src/webgl/puddleShader.js';

function makeHumanVehicle(siteId = 'den-1'): { world: ReturnType<typeof createWorld>; v: Vehicle } {
  const world = createWorld({ seed: 901, siteId, agents: 0 });
  const v = spawnPlayerVehicle(world, 'arcade-1', 'ArcadePilot', 'freerange')!;
  v.px = 14.5;
  v.py = 10.5;
  v.tile = { x: 14, y: 10 };
  v.angle = 0;
  v.speedNow = 0;
  v.fork = 0.2;
  return { world, v };
}

describe('Pack A: WheelOdometer chassis roll, suspension spring & reverseLook', () => {
  it('computes clamped centrifugal lateral roll amplified by fork height', () => {
    const runTurn = (fork: number) => {
      const odo = new WheelOdometer();
      let lastRoll = 0;
      let a = 0;
      let x = 10;
      let y = 10;
      for (let i = 0; i < 16; i++) {
        const nowMs = 1000 + i * 32;
        const speed = 3.2;
        const dt = 0.032;
        x += Math.cos(a) * speed * dt;
        y += Math.sin(a) * speed * dt;
        a += 2.6 * dt; // turning right (+yawRate)
        const wm = odo.update('V1', { x, y, a }, nowMs, fork);
        lastRoll = wm.roll ?? 0;
      }
      return lastRoll;
    };

    const lowForkRoll = runTurn(0.1);
    const highForkRoll = runTurn(0.95);
    // Right turn leans outward (negative roll toward -y normal)
    expect(lowForkRoll).toBeLessThan(-0.01);
    expect(Math.abs(highForkRoll)).toBeGreaterThan(Math.abs(lowForkRoll));
    expect(Math.abs(highForkRoll)).toBeLessThanOrEqual(MAX_ROLL + 1e-6);
  });

  it('bounces vertically on kickSuspension, clamps within ±MAX_SUSPENSION_Z, and settles to 0 even when parked', () => {
    const odo = new WheelOdometer();
    const pose = { x: 8, y: 8, a: 0 };
    odo.update('V1', pose, 1000, 0.2);

    // Heavy squat on cargo pick (-1.4)
    odo.kickSuspension('V1', -1.4);
    let minZ = 0;
    for (let i = 1; i <= 25; i++) {
      const wm = odo.update('V1', pose, 1000 + i * 25, 0.2);
      const z = wm.suspensionZ ?? 0;
      minZ = Math.min(minZ, z);
      expect(Math.abs(z)).toBeLessThanOrEqual(MAX_SUSPENSION_Z + 1e-6);
    }
    expect(minZ).toBeLessThan(-0.5);
    // Settled cleanly after ~1s
    let settled = 0;
    for (let i = 26; i <= 60; i++) {
      settled = odo.update('V1', pose, 1000 + i * 25, 0.2).suspensionZ ?? 0;
    }
    expect(Math.abs(settled)).toBeLessThan(0.05);

    // Upward rebound on cargo drop (+0.9)
    odo.kickSuspension('V1', 0.9);
    const afterDrop = odo.update('V1', pose, 1000 + 61 * 25, 0.2);
    expect(afterDrop.suspensionZ ?? 0).toBeGreaterThan(0.1);
  });

  it('tracks smooth reverseLook in [-1, 1] while reversing and returns to 0 moving forward', () => {
    const odo = new WheelOdometer();
    let x = 20;
    let revVal = 0;
    for (let i = 0; i < 15; i++) {
      x -= 0.05; // moving -x while facing +x (reversing)
      const wm = odo.update('V1', { x, y: 10, a: 0 }, 1000 + i * 32);
      revVal = wm.reverseLook ?? 0;
    }
    expect(Math.abs(revVal)).toBeGreaterThan(0.4);
    expect(Math.abs(revVal)).toBeLessThanOrEqual(1);

    // Driving forward decays reverseLook back to 0
    for (let i = 15; i < 55; i++) {
      x += 0.08;
      const wm = odo.update('V1', { x, y: 10, a: 0 }, 1000 + i * 32);
      revVal = wm.reverseLook ?? 0;
    }
    expect(Math.abs(revVal)).toBeLessThan(0.05);
  });
});

describe('Pack A: vehicleParts roll, suspensionZ, and operator reverse look', () => {
  it('applies roll and suspensionZ to sprung parts only, keeping wheels grounded, and turns operator head on reverseLook', () => {
    const { v } = makeHumanVehicle('den-1');
    const pose = { x: 10, y: 10, a: 0 };

    const base = vehicleParts(v, pose, 1000, 'den-1', false, 0, {
      motion: { travel: 0, steer: 0, pitch: 0, roll: 0, suspensionZ: 0, reverseLook: 0 },
    });
    const active = vehicleParts(v, pose, 1000, 'den-1', false, 0, {
      motion: { travel: 0, steer: 0, pitch: 0, roll: 0.07, suspensionZ: -1.2, reverseLook: 0.9 },
    });

    const wheelRoles = new Set(['wheel', 'hub', 'lug']);
    const baseWheels = base.filter((p) => p.role && wheelRoles.has(p.role));
    const activeWheels = active.filter((p) => p.role && wheelRoles.has(p.role));
    expect(activeWheels.length).toBeGreaterThan(0);
    for (let i = 0; i < baseWheels.length; i++) {
      expect(activeWheels[i]!.z0).toBeCloseTo(baseWheels[i]!.z0, 6);
      expect(activeWheels[i]!.roll).toBeUndefined();
    }

    const baseRoof = base.find((p) => p.role === 'guardRoof')!;
    const activeRoof = active.find((p) => p.role === 'guardRoof')!;
    expect(activeRoof.roll).toBeCloseTo(0.07, 6);
    expect(activeRoof.cy).toBeGreaterThan(baseRoof.cy + 0.02); // rolled toward +y normal
    expect(activeRoof.z0).toBeLessThan(baseRoof.z0); // dipped by suspensionZ -1.2

    // Operator head/hat parts get reverse shoulder-check yaw
    const activeOps = active.filter((p) => p.role === 'operator');
    expect(activeOps.some((p) => typeof p.yaw === 'number' && Math.abs(p.yaw) > 0.3)).toBe(true);
  });
});

describe('Pack A: ParticleSystem bespoke kinetic emitters', () => {
  it('emits drift smoke, scrape sparks, wet splash, near-miss arc, and draft ribbons while respecting caps & reducedMotion', () => {
    const ps = new ParticleSystem();

    ps.emitDriftSmoke(5, 5, 0, { count: 3 });
    expect(ps.particles.some((p) => p.kind === 'puff')).toBe(true);

    ps.clear();
    ps.emitScrapeSparks(5, 5, 0, { count: 8 });
    expect(ps.particles).toHaveLength(8);
    expect(ps.particles.every((p) => p.kind === 'spark')).toBe(true);

    ps.clear();
    ps.emitWetSplash(5, 5, 0, { count: 6, color: '#0D9488', sheenColor: '#99F6E4' });
    expect(ps.particles).toHaveLength(6);
    expect(ps.particles.every((p) => p.kind === 'splash')).toBe(true);
    expect(ps.particles.some((p) => p.color === '#0D9488')).toBe(true);

    ps.clear();
    ps.emitNearMissArc(5, 5, 0, { count: 10 });
    expect(ps.particles).toHaveLength(10);
    expect(ps.particles.every((p) => p.kind === 'spark')).toBe(true);

    ps.clear();
    ps.emitDraftRibbon(5, 5, 0, { count: 2 });
    expect(ps.particles).toHaveLength(2);

    // Strictly honors MAX_PARTICLES under flooding across all 5 emitters.
    for (let i = 0; i < 60; i++) {
      ps.emitDriftSmoke(5, 5, 0, { count: 3 });
      ps.emitScrapeSparks(5, 5, 0, { count: 8 });
      ps.emitWetSplash(5, 5, 0, { count: 6 });
      ps.emitNearMissArc(5, 5, 0, { count: 8 });
      ps.emitDraftRibbon(5, 5, 0, { count: 2 });
    }
    expect(ps.particleCount).toBe(MAX_PARTICLES);

    // Emits nothing under reducedMotion=true or enabled=false.
    ps.setPolicy(true, true);
    ps.emitDriftSmoke(5, 5, 0);
    ps.emitScrapeSparks(5, 5, 0);
    ps.emitWetSplash(5, 5, 0);
    ps.emitNearMissArc(5, 5, 0);
    ps.emitDraftRibbon(5, 5, 0);
    expect(ps.particleCount).toBe(0);

    ps.setPolicy(false, false);
    ps.emitScrapeSparks(5, 5, 0);
    expect(ps.particleCount).toBe(0);
  });
});

describe('Pack A: calloutFor and audioParams eventCue recipes', () => {
  it('maps Pack A events to crisp callouts and procedural synth cues', () => {
    const mk = (type: string, extra: Record<string, unknown> = {}): SimEvent => ({
      t: 40,
      type,
      text: '',
      vid: 'H1',
      ...extra,
    });

    expect(calloutFor(mk('drift_boost', { charge: 0.8 }), 'H1')).toEqual({
      text: 'APEX KICK!',
      tone: 'good',
    });
    expect(calloutFor(mk('hydroplane'), 'H1')).toEqual({
      text: 'HYDROPLANE!',
      tone: 'bad',
    });
    expect(calloutFor(mk('hydroplane_save'), 'H1')).toEqual({
      text: 'NICE SAVE!',
      tone: 'good',
    });
    expect(calloutFor(mk('stack_save'), 'H1')).toEqual({
      text: 'STACK SAVED!',
      tone: 'good',
    });
    expect(calloutFor(mk('drift_boost'), 'H2')).toBeNull();

    for (const kind of ['drift_boost', 'hydroplane', 'hydroplane_save', 'stack_save', 'bump'] as const) {
      const cue = eventCue(mk(kind, { charge: 0.9, intensity: 0.8 }), 'H1');
      expect(cue?.kind).toBe(kind);
      expect(cue!.tones.length).toBeGreaterThanOrEqual(2);
      expect(eventCue(mk(kind), 'OTHER')).toBeNull();
    }
    expect(eventCue(mk('hydroplane'), 'H1')?.noise).toBeDefined();
    expect(eventCue(mk('bump', { intensity: 0.9 }), 'H1')?.noise).toBeDefined();
  });
});

describe('Pack A: PresentationState wet tyres, scrape sparks, suspension kicks & arcade event juice', () => {
  it('emits site-tinted wet splash on spill entry and wet tyre tracks for ~2.5s after exiting', () => {
    const { world, v } = makeHumanVehicle('slc-2');
    const slcTint = puddleTintForSite('slc-2');
    const spill = spawnHazard(world, { x: 15, y: 10 })!;
    expect(spill).toBeTruthy();

    const pres = new PresentationState({ reducedMotion: false });
    // Frame 0: just before the spill tile (x=14.5)
    pres.step(world, { myVid: v.id, myPose: { x: 14.5, y: 10.5, a: 0 } }, 1000);
    // Frame 1: drive onto spill tile (x=15.3) -> wet splash + wet tracks
    const onSpill = pres.step(world, { myVid: v.id, myPose: { x: 15.3, y: 10.5, a: 0 } }, 1050);
    expect(onSpill.particles.some((p) => p.kind === 'splash' && p.color === slcTint.baseHex)).toBe(true);

    // Frames 2..4: leave spill tile (x=16.2..17.4) within 2.5s -> continues leaving SLC-2 teal tracks
    let afterExit = onSpill;
    for (let i = 1; i <= 3; i++) {
      afterExit = pres.step(
        world,
        { myVid: v.id, myPose: { x: 15.6 + i * 0.35, y: 10.5, a: 0 } },
        1050 + i * 100,
      );
    }
    const wetTracks = afterExit.skids.filter((s) => s.color === slcTint.baseHex);
    expect(wetTracks.length).toBeGreaterThanOrEqual(4);
  });

  it('wires scrape sparks, drift_boost arcs, bump/cargo suspension kicks, and hydroplane/driftCharge snapshots', () => {
    const { world, v } = makeHumanVehicle('den-1');
    const pres = new PresentationState({ reducedMotion: false });

    // Initialize pose & cargo baseline
    pres.step(world, { myVid: v.id, myPose: { x: 14.5, y: 10.5, a: 0 } }, 1000);

    // Scrape emits metallic sparks (not splash) and kicks suspension
    pres.onSimEvent({ t: world.t, type: 'scrape', text: 'Scrape', vid: v.id, x: 14.5, y: 10.5 }, world, v.id, 1020);
    expect(pres.particles.particles.some((p) => p.kind === 'spark')).toBe(true);
    expect(pres.particles.particles.some((p) => p.kind === 'splash')).toBe(false);
    const afterScrape = pres.step(world, { myVid: v.id, myPose: { x: 14.5, y: 10.5, a: 0 } }, 1040);
    expect(afterScrape.wheelMotion.get(v.id)?.suspensionZ ?? 0).toBeLessThan(-0.1);
    expect(Math.hypot(afterScrape.shakeOffset?.x ?? 0, afterScrape.shakeOffset?.y ?? 0)).toBeGreaterThan(0);

    // drift_boost fires APEX KICK! callout + spark arc + smoke
    pres.particles.clear();
    pres.onSimEvent(
      { t: world.t, type: 'drift_boost', text: 'Apex', vid: v.id, charge: 0.85, x: 14.5, y: 10.5 },
      world,
      v.id,
      1100,
    );
    expect(pres.callouts.some((c) => c.text === 'APEX KICK!' && c.tone === 'good')).toBe(true);
    expect(pres.particles.particles.some((p) => p.kind === 'spark')).toBe(true);
    expect(pres.particles.particles.some((p) => p.kind === 'puff')).toBe(true);

    // Cargo pickup kicks heavy squat (-1.4)
    v.cargo = [{ id: 501, p0: false, bay: 'E1', value: 15, due: 50, slot: { ax: 14, ay: 10 } } as never];
    pres.step(world, { myVid: v.id, myPose: { x: 14.5, y: 10.5, a: 0 } }, 1500);
    const pickFrame = pres.step(world, { myVid: v.id, myPose: { x: 14.5, y: 10.5, a: 0 } }, 1530);
    expect(pickFrame.wheelMotion.get(v.id)?.suspensionZ ?? 0).toBeLessThan(-0.3);

    // Hydroplane & driftCharge read-only snapshots exposed on PresentationFrame
    const h = spawnHazard(world, { x: 16, y: 10 })!;
    v.speedNow = 3.0;
    triggerHydroplane(world, v, h);
    const hydroFrame = pres.step(world, { myVid: v.id, myPose: { x: 15.2, y: 10.5, a: 0 } }, 1600);
    expect(hydroFrame.hydroplaningIds?.has(v.id)).toBe(true);

    // Build driftCharge on a second vehicle and confirm driftCharge snapshot + drift smoke
    const v2 = spawnPlayerVehicle(world, 'drifter-2', 'Drifter', 'freerange')!;
    v2.px = 20.5;
    v2.py = world.map.hwyY[1]! + 0.5;
    v2.tile = { x: 20, y: world.map.hwyY[1]! };
    v2.angle = 0;
    v2.speedNow = 3.2;
    for (let i = 0; i < 8; i++) {
      v2.px = 20.5;
      v2.py = world.map.hwyY[1]! + 0.5;
      v2.tile = { x: 20, y: world.map.hwyY[1]! };
      stepHuman(world, v2, { up: true, down: false, left: false, right: true }, 0.05);
    }
    const driftFrame = pres.step(world, { myVid: v.id, myPose: { x: 15.2, y: 10.5, a: 0 } }, 1650);
    expect(driftFrame.driftCharge?.get(v2.id) ?? 0).toBeGreaterThan(0.2);
  });
});
