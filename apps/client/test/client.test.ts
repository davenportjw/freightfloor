import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { quantiseCoord } from '@warehouse/protocol';
import {
  applyClientInputSlice,
  createWorld,
  getVehicleSlipVel,
  postOrder,
  serialize,
  setVehicleSlipVel,
  spawnPlayerVehicle,
  stepHuman,
} from '@warehouse/sim';
import {
  applyQuantisedDelta,
  formatRunDisplayName,
  nextRunDisplayName,
  parseRunDisplayName,
  reconcilePredictedVehicle,
  validateClientDisplayName,
} from '../src/main.js';
import { InputController, PREDICTION_GRACE_MS, thumbstickDirsFromVector } from '../src/input.js';
import { type RenderVehicleOverlay } from '../src/renderer.js';

describe('@warehouse/client (M4)', () => {
  it('validates display names and rejects XSS payloads', () => {
    expect(validateClientDisplayName('<script>x</script>').ok).toBe(false);
    expect(validateClientDisplayName('img onerror=1').ok).toBe(false);
    expect(validateClientDisplayName('').ok).toBe(false);
    expect(validateClientDisplayName('   ').ok).toBe(false);
    expect(validateClientDisplayName('A'.repeat(19)).ok).toBe(false);

    const valid = validateClientDisplayName('  Alice_Op-1.0  ');
    expect(valid.ok).toBe(true);
    expect(valid.name).toBe('Alice_Op-1.0');
  });

  it('formats and increments Run N screen names within the 18-char display name limit', () => {
    expect(parseRunDisplayName('Alex')).toEqual({ baseName: 'Alex', runNumber: 1 });
    expect(parseRunDisplayName('Alex Run 3')).toEqual({ baseName: 'Alex', runNumber: 3 });
    expect(formatRunDisplayName('Alex', 1)).toBe('Alex Run 1');
    expect(nextRunDisplayName('Alex Run 1')).toBe('Alex Run 2');
    expect(nextRunDisplayName('Alex Run 2')).toBe('Alex Run 3');

    // Long base names are clipped so `Base Run N` never exceeds 18 chars and stays valid
    const longFormatted = formatRunDisplayName('ForkliftMaster99', 12);
    expect(longFormatted.length).toBeLessThanOrEqual(18);
    expect(validateClientDisplayName(longFormatted).ok).toBe(true);
    expect(parseRunDisplayName(longFormatted).runNumber).toBe(12);
  });

  it('no longer ships a baked sprite atlas (every model is procedural)', () => {
    expect(existsSync(resolve(import.meta.dirname, '../public/assets/atlas.json'))).toBe(false);
    expect(existsSync(resolve(import.meta.dirname, '../public/assets/atlas.png'))).toBe(false);
  });

  it('applies quantised deltas to AI vehicles while preserving local prediction on myVid', () => {
    const w = createWorld({ seed: 7, siteId: 'den-1' });
    const v1 = w.vehicles[0];
    const v2 = w.vehicles[1];
    v1.px = 10;
    v1.py = 10;
    v2.px = 20;
    v2.py = 20;

    const overlays = new Map<string, RenderVehicleOverlay>();
    applyQuantisedDelta(
      w,
      [
        {
          id: v1.id,
          qx: quantiseCoord(14.5),
          qy: quantiseCoord(15.25),
          battery: 88,
          humanCharging: true,
          brainThinking: true,
        },
        {
          id: v2.id,
          qx: quantiseCoord(22.5),
          qy: quantiseCoord(24.75),
          battery: 72,
          brainError: 'Quota limit reached',
          lastReason: 'Holding position safely',
        },
      ],
      v1.id, // v1 is locally driven by this player
      overlays,
    );

    // v1 position is preserved (predicted locally), battery and humanCharging updated
    expect(v1.px).toBe(10);
    expect(v1.py).toBe(10);
    expect(v1.battery).toBe(88);
    expect(v1.humanCharging).toBe(true);
    expect(overlays.get(v1.id)?.brainThinking).toBe(true);

    // v2 position is updated from quantised coordinates
    expect(v2.px).toBeCloseTo(22.5, 5);
    expect(v2.py).toBeCloseTo(24.75, 5);
    expect(v2.battery).toBe(72);
    expect(v2.brainError).toBe('Quota limit reached');
    // A bare lastReason must NOT fabricate a decision (no invented model/latency).
    expect(v2.lastDecision ?? null).toBeNull();
  });

  it('reconciles client-predicted vehicle against server ack and replays unacked inputs', () => {
    const w = createWorld({ seed: 11, siteId: 'den-1' });
    const v = w.vehicles[0];
    v.human = true;
    v.state = 'driven';
    v.px = 10;
    v.py = 2; // On highway row y=2
    v.tile = { x: 10, y: 2 };
    v.angle = 0;
    v.speedNow = 0;

    const inputForward = { up: true, down: false, left: false, right: false };
    stepHuman(w, v, inputForward, 0.05);
    const afterOneStepX = v.px;
    expect(afterOneStepX).toBeGreaterThan(10);

    // Server acks seq=1 at (10, 2), with seq=2 still unacked
    const remaining = reconcilePredictedVehicle(
      w,
      v,
      {
        type: 'ack',
        seq: 1,
        t: w.t,
        x: 10,
        y: 2,
        angle: 0,
        speedNow: 0,
      },
      [
        { seq: 1, input: inputForward, dt: 0.05 },
        { seq: 2, input: inputForward, dt: 0.05 },
      ],
    );

    expect(remaining).toHaveLength(1);
    expect(remaining[0].seq).toBe(2);
    expect(v.px).toBeCloseTo(afterOneStepX, 5);
  });

  it('syncs forkTarget from server fork deltas so local prediction does not bob the forks', async () => {
    const { RackLiftController } = await import('../src/ui/rackLiftMinigame.js');
    const { drawVehicle } = await import('../src/render/vehicles.js');
    const { dashView } = await import('../src/ui/dash.js');
    const w = createWorld({ seed: 11, siteId: 'den-1' });
    const v = w.vehicles[0];
    v.human = true;
    v.state = 'driven';
    v.px = 10;
    v.py = 2;
    v.tile = { x: 10, y: 2 };
    v.fork = 0.15;
    v.forkTarget = 0; // stale target, e.g. left over from join or a cancelled rack lift
    v.cargo = [{ id: 101, p0: false, bay: 'E1', value: 10, due: 100 } as any];

    applyQuantisedDelta(
      w,
      [{ id: v.id, qx: quantiseCoord(10), qy: quantiseCoord(2), fork: 0.3 }],
      v.id,
      new Map<string, RenderVehicleOverlay>(),
    );
    expect(v.fork).toBe(0.3);
    expect(v.forkTarget).toBe(0.3);

    // Stepping RackLiftController while disabled (the default) must not reset forkTarget to 0,
    // and drawVehicle must keep drawing the carried pallet at travel fork height 0.3 without blinking.
    const rackLift = new RackLiftController();
    const inputForward = { up: true, down: false, left: false, right: false };
    const cargoDraws: number[] = [];
    let frameDraws = 0;
    const mockPt: any = {
      ctx: { save() {}, restore() {}, setLineDash() {}, globalAlpha: 1 },
      circleGrid: () => [],
      poly: () => {},
      P: (x: number, y: number, z = 0) => [x, y - z],
      oBox: () => {
        frameDraws++;
      },
      cyl: () => {
        frameDraws++;
      },
    };
    for (let i = 0; i < 10; i++) {
      rackLift.step(16, w, v, false);
      stepHuman(w, v, inputForward, 0.05);
      drawVehicle(mockPt, v, { x: v.px, y: v.py, a: v.angle }, {
        worldT: w.t,
        dim: false,
        emphasised: true,
        brainError: false,
        pulse: () => 0.5,
        nowMs: i * 16,
        siteId: 'den-1',
      });
      cargoDraws.push(frameDraws);
      frameDraws = 0;
    }
    expect(v.fork).toBeCloseTo(0.3, 6);
    expect(v.forkTarget).toBe(0.3);
    expect(cargoDraws).toHaveLength(10);
    expect(new Set(cargoDraws).size).toBe(1); // same parts every frame: the load never blinks

    // dashView shows Battery immediately when boost is held and reflects fractional drain below 100%
    expect(dashView({ battery: 100, input: { boost: false } }).showBattery).toBe(false);
    const boostedDash = dashView({ battery: 99.8, input: { boost: true } });
    expect(boostedDash.showBattery).toBe(true);
    expect(boostedDash.battery).toBe(99);
    expect(boostedDash.boosting).toBe(true);
  });

  it('keeps predicting while coasting, streams at 10 Hz while moving, and keeps the visual pose continuous across acks', () => {
    const w = createWorld({ seed: 13, siteId: 'den-1' });
    const v = w.vehicles[0];
    v.human = true;
    v.state = 'driven';
    v.px = 10;
    v.py = 2.5;
    v.tile = { x: 10, y: 2 };
    v.angle = 0;
    v.speedNow = 0;

    const sent: Array<{ seq: number; dt?: number; up: boolean }> = [];
    const ctrl = new InputController((m) => sent.push(m), () => true);
    ctrl.keyDown({ code: 'KeyW' }, 0);
    ctrl.predict(w, v, 50);
    ctrl.keyUp({ code: 'KeyW' }, 50); // seq 2 closes the 50 ms W slice
    expect(sent.at(-1)).toMatchObject({ seq: 2, up: false, dt: 0.05 });
    ctrl.predict(w, v, 30);

    // Still coasting: prediction stays on, and the stream keeps flowing at 10 Hz so the
    // server never has to guess the coast on its own.
    expect(v.speedNow).toBeGreaterThan(0.1);
    expect(ctrl.predicting(50 + PREDICTION_GRACE_MS + 500, v)).toBe(true);
    expect(ctrl.tick(150, false, true)).toBe(true);
    expect(sent.at(-1)).toMatchObject({ seq: 3, dt: 0.03 });
    expect(ctrl.tick(150, false, false)).toBe(false);

    // A genuine correction is blended: the visual pose is C0 continuous across the ack.
    const before = ctrl.visualPose(v);
    ctrl.applyAck(w, v, { type: 'ack', seq: 1, t: 1.0, x: 10.02, y: 2.5, angle: 0, speedNow: 0.2 });
    const after = ctrl.visualPose(v);
    expect(after.x).toBeCloseTo(before.x, 4);
    expect(after.y).toBeCloseTo(before.y, 4);
    expect(after.a).toBeCloseTo(before.a, 4);
  });

  it('flush() closes the open predicted slice before E so the server judges reach at the seen pose', () => {
    const w = createWorld({ seed: 13, siteId: 'den-1' });
    const v = w.vehicles[0];
    v.human = true;
    v.state = 'driven';
    v.px = 10;
    v.py = 2.5;
    v.tile = { x: 10, y: 2 };
    v.angle = 0;
    v.speedNow = 0;

    const sent: Array<{ type: string; seq: number; dt?: number; up: boolean }> = [];
    const ctrl = new InputController((m) => sent.push(m as (typeof sent)[number]), () => true);
    ctrl.keyDown({ code: 'KeyW' }, 0);
    ctrl.predict(w, v, 60);
    const before = sent.length;

    // 60 ms of W predicted locally but not yet streamed: flush sends exactly that slice.
    expect(ctrl.flush(60)).toBe(true);
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)).toMatchObject({ type: 'input', up: true, dt: 0.06 });

    // Nothing left to sync: a second flush (or one with no motion) sends nothing.
    expect(ctrl.flush(61)).toBe(false);
    expect(sent.length).toBe(before + 1);

    // Not driving: never sends.
    const idle = new InputController((m) => sent.push(m as (typeof sent)[number]), () => false);
    expect(idle.flush(0)).toBe(false);
  });

  it('accepts server pose on myVid when Co-Pilot autopilot is active and updates directive', () => {
    const w = createWorld({ seed: 19, siteId: 'den-1' });
    const v1 = w.vehicles[0]!;
    v1.px = 5;
    v1.py = 5;
    v1.autopilot = false;

    const overlays = new Map<string, RenderVehicleOverlay>();
    applyQuantisedDelta(
      w,
      [
        {
          id: v1.id,
          qx: quantiseCoord(12.25),
          qy: quantiseCoord(8.5),
          angle: 1.5,
          battery: 76,
          autopilot: true,
          directive: {
            autopilot: true,
            persona: 'Sprinter',
            priority: 'p0_first',
            immediateTask: 'auto',
            tactics: { chargeAt: 35 },
            summary: 'Sprinter · P0 First',
          },
        },
      ],
      v1.id, // v1 is myVid, but autopilot is true in delta
      overlays,
    );

    expect(v1.autopilot).toBe(true);
    expect(v1.px).toBeCloseTo(12.25, 5);
    expect(v1.py).toBeCloseTo(8.5, 5);
    expect(v1.directive?.persona).toBe('Sprinter');
    expect(v1.directive?.priority).toBe('p0_first');
    expect(v1.directive?.tactics?.chargeAt).toBe(35);
  });

  it('applies personal Blitz run telemetry and streak fields from quantised delta', () => {
    const w = createWorld({ seed: 23, siteId: 'den-1' });
    const v1 = w.vehicles[0]!;
    const overlays = new Map<string, RenderVehicleOverlay>();
    applyQuantisedDelta(
      w,
      [
        {
          id: v1.id,
          qx: quantiseCoord(v1.px),
          qy: quantiseCoord(v1.py),
          angle: 0,
          battery: 0,
          runMode: 'blitz',
          runStartedAt: 100,
          runEndsAt: 130,
          runPts: 145,
          runDeliveries: 6,
          runOnTime: 5,
          runIncidents: 0,
          streak: 5,
          bestStreak: 6,
          runFinished: true,
        },
      ],
      v1.id,
      overlays,
    );

    expect(v1.runMode).toBe('blitz');
    expect(v1.runStartedAt).toBe(100);
    expect(v1.runEndsAt).toBe(130);
    expect(v1.runPts).toBe(145);
    expect(v1.runDeliveries).toBe(6);
    expect(v1.runOnTime).toBe(5);
    expect(v1.streak).toBe(5);
    expect(v1.bestStreak).toBe(6);
    expect(v1.runFinished).toBe(true);

    // A stale in-flight delta generated 1 tick earlier must not reset myVid's started Blitz clock or finished state
    w.t = 130;
    applyQuantisedDelta(
      w,
      [
        {
          id: v1.id,
          qx: quantiseCoord(v1.px),
          qy: quantiseCoord(v1.py),
          angle: 0,
          runMode: 'blitz',
          runStartedAt: null,
          runEndsAt: null,
          runFinished: false,
        },
      ],
      v1.id,
      overlays,
    );
    expect(v1.runStartedAt).toBe(100);
    expect(v1.runEndsAt).toBe(130);
    expect(v1.runFinished).toBe(true);
  });

  it('quantises virtual thumbstick vectors into 8-way driving directions and 2:1 isometric world moveAngle', () => {
    // Inside deadzone -> neutral with null moveAngle
    const dead = thumbstickDirsFromVector(4, -5, 10, 38);
    expect(dead).toMatchObject({
      up: false,
      down: false,
      left: false,
      right: false,
      active: false,
      moveAngle: null,
    });

    // Straight up on screen (dx=0, dy=-30) -> isometric world (-1, -1) = -3*pi/4
    const up = thumbstickDirsFromVector(0, -30, 10, 38);
    expect(up).toMatchObject({ up: true, down: false, left: false, right: false, active: true });
    expect(up.moveAngle).toBeCloseTo(-3 * (Math.PI / 4), 2);

    // Straight down on screen (dx=0, dy=30) -> isometric world (+1, +1) = +pi/4
    const down = thumbstickDirsFromVector(0, 30, 10, 38);
    expect(down.moveAngle).toBeCloseTo(Math.PI / 4, 2);

    // Straight right on screen (dx=30, dy=0) -> isometric world (+1, -1) = -pi/4
    const right = thumbstickDirsFromVector(30, 0, 10, 38);
    expect(right.moveAngle).toBeCloseTo(-Math.PI / 4, 2);

    // Straight left on screen (dx=-30, dy=0) -> isometric world (-1, +1) = +3*pi/4
    const left = thumbstickDirsFromVector(-25, 0, 10, 38);
    expect(left).toMatchObject({ up: false, down: false, left: true, right: false, active: true });
    expect(left.moveAngle).toBeCloseTo(3 * (Math.PI / 4), 2);

    // Forward-right diagonal on screen (dx=28, dy=-28) -> clamped radius 38
    const upRight = thumbstickDirsFromVector(28, -28, 10, 38);
    expect(upRight).toMatchObject({ up: true, down: false, left: false, right: true, active: true });
    expect(Math.hypot(upRight.clampedX, upRight.clampedY)).toBeCloseTo(38, 4);

    // Reverse-left diagonal on screen (dx=-22, dy=22 -> wx=22, wy=66 -> atan2(3, 1))
    const downLeft = thumbstickDirsFromVector(-22, 22, 10, 38);
    expect(downLeft).toMatchObject({ up: false, down: true, left: true, right: false, active: true });
    expect(downLeft.moveAngle).toBeCloseTo(Math.atan2(3, 1), 2);

    // 2:1 isometric +Y world axis on screen (dx=-28, dy=14 -> wx=0, wy=56 -> +pi/2)
    const isoWorldSouth = thumbstickDirsFromVector(-28, 14, 10, 38);
    expect(isoWorldSouth.moveAngle).toBeCloseTo(Math.PI / 2, 2);
  });

  it('merges touch moveAngle and keyboard directions in InputController without clobbering held keys', () => {
    const sent: Array<{
      seq: number;
      up: boolean;
      down: boolean;
      left: boolean;
      right: boolean;
      boost?: boolean;
      moveAngle?: number | null;
    }> = [];
    const ctrl = new InputController((msg) => sent.push(msg), () => true);

    // Touch thumbstick steers with continuous board moveAngle
    ctrl.setTouchDirs({ up: true, right: true, moveAngle: -0.5 }, 100);
    expect(sent.at(-1)).toMatchObject({
      up: true,
      down: false,
      left: false,
      right: true,
      boost: false,
      moveAngle: -0.5,
    });

    // Sub-threshold moveAngle jitter (< 0.06 rad) with identical booleans does not spam network packets
    const countBeforeJitter = sent.length;
    ctrl.setTouchDirs({ up: true, right: true, moveAngle: -0.52 }, 105);
    expect(sent.length).toBe(countBeforeJitter);

    // Meaningful moveAngle rotation (>= 0.06 rad) sends an updated packet even within the same 8-way sector
    ctrl.setTouchDirs({ up: true, right: true, moveAngle: -0.35 }, 110);
    expect(sent.length).toBe(countBeforeJitter + 1);
    expect(sent.at(-1)?.moveAngle).toBeCloseTo(-0.35, 5);

    // Keyboard Shift held for boost while thumbstick is held
    ctrl.keyDown({ code: 'ShiftLeft' }, 120);
    expect(ctrl.isBoostHeld()).toBe(true);
    expect(sent.at(-1)).toMatchObject({ up: true, right: true, boost: true, moveAngle: -0.35 });

    // Releasing touch clears moveAngle to null while preserving keyboard Shift boost until keyUp
    ctrl.releaseTouch(150);
    expect(ctrl.isBoostHeld()).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      up: false,
      down: false,
      left: false,
      right: false,
      boost: true,
      moveAngle: null,
    });

    ctrl.keyUp({ code: 'ShiftLeft' }, 180);
    expect(ctrl.isBoostHeld()).toBe(false);
    expect(sent.at(-1)).toMatchObject({ up: false, boost: false });
  });

  it('client-timed stream: server slices reproduce client prediction so steering taps never wobble the heading', () => {
    // Minimal client <-> server loop with jittered latency. The server applies each input's
    // client-measured slice on arrival (as apps/site does) and acks the pose; the client
    // reconciles. Corrections must be ~0, i.e. no left-right heading/position wobble.
    const sw = createWorld({ seed: 29, agents: 0 });
    const cw = createWorld({ seed: 29, agents: 0 });
    const sv = spawnPlayerVehicle(sw, 'wob', 'Wobble')!;
    const cv = cw.vehicles.find((x) => x.id === sv.id) ?? spawnPlayerVehicle(cw, 'wob', 'Wobble')!;
    const hy = sw.map.hwyY[1]!;
    for (const v of [sv, cv]) {
      v.px = 4.5;
      v.py = hy + 2.5;
      v.tile = { x: 4, y: hy + 2 };
      v.angle = 0;
      v.speedNow = 0;
    }
    let seed = 7;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const pending: Array<{ at: number; fn: () => void }> = [];
    let up = 0;
    let down = 0;
    let now = 0;
    const ctrl = new InputController(
      (msg) => {
        up = Math.max(up, now + 40 + (rand() - 0.5) * 30);
        pending.push({
          at: up,
          fn: () => {
            const next = { up: msg.up, down: msg.down, left: msg.left, right: msg.right, boost: Boolean(msg.boost) };
            applyClientInputSlice(sw, sv, { ...sv.input }, msg.dt ?? 0, next);
            const slip = getVehicleSlipVel(sv);
            const hasSlip = Math.abs(slip) > 1e-3;
            const sway = sv.sway ?? 0;
            const swayVel = sv.swayVel ?? 0;
            const hasSway = Math.abs(sway) > 1e-4 || Math.abs(swayVel) > 1e-4;
            const ack = {
              type: 'ack' as const,
              seq: msg.seq,
              t: sw.t,
              x: sv.px,
              y: sv.py,
              ...(hasSlip
                ? {
                    vx: Math.cos(sv.angle) * sv.speedNow - Math.sin(sv.angle) * slip,
                    vy: Math.sin(sv.angle) * sv.speedNow + Math.cos(sv.angle) * slip,
                  }
                : {}),
              angle: sv.angle,
              speedNow: sv.speedNow,
              ...(hasSway ? { sway, swayVel } : {}),
            };
            down = Math.max(down, up + 40 + (rand() - 0.5) * 30);
            pending.push({ at: down, fn: () => ctrl.applyAck(cw, cv, ack) });
          },
        });
      },
      () => true,
    );
    const held = { KeyW: false, KeyA: false, KeyD: false };
    let maxAngleErr = 0;
    let maxPosErr = 0;
    let last = 0;
    for (now = 0; now < 2400; now += 1000 / 60) {
      const want = {
        KeyW: now > 50,
        KeyA: now % 700 > 400 && now % 700 < 520,
        KeyD: now % 1100 > 800 && now % 1100 < 900,
      };
      for (const code of Object.keys(held) as Array<keyof typeof held>) {
        if (want[code] !== held[code]) {
          held[code] = want[code];
          if (want[code]) ctrl.keyDown({ code }, now);
          else ctrl.keyUp({ code }, now);
        }
      }
      pending.sort((a, b) => a.at - b.at);
      while (pending.length && pending[0]!.at <= now) {
        pending.shift()!.fn();
        maxAngleErr = Math.max(maxAngleErr, Math.abs(ctrl.errorAngle));
        maxPosErr = Math.max(maxPosErr, Math.hypot(ctrl.errorX, ctrl.errorY));
      }
      if (ctrl.predicting(now, cv)) ctrl.predict(cw, cv, now - last);
      last = now;
      ctrl.tick(now, false, Math.abs(cv.speedNow) > 0.001);
    }
    expect(Math.abs(cv.angle)).toBeGreaterThan(0.1); // it really steered
    expect(maxAngleErr).toBeLessThan(0.005);
    expect(maxPosErr).toBeLessThan(0.01);
  });

  it('default keyboard steering turns left (CCW) on ArrowLeft and right (CW) on ArrowRight from spawn angle 0', () => {
    const w = createWorld({ seed: 29, agents: 0 });
    const v = spawnPlayerVehicle(w, 'lr', 'SteerCheck')!;
    v.angle = 0;
    v.speedNow = 0;
    const sent: Array<{ left: boolean; right: boolean; moveAngle?: number | null }> = [];
    const ctrl = new InputController(
      (msg) => sent.push(msg),
      () => true,
    );

    ctrl.keyDown({ code: 'ArrowLeft' }, 0);
    expect(sent.at(-1)?.moveAngle).toBeUndefined();
    ctrl.predict(w, v, 100);
    expect(v.angle).toBeLessThan(-0.1); // Left turns CCW (negative angle delta), never right

    ctrl.keyUp({ code: 'ArrowLeft' }, 100);
    const afterLeft = v.angle;
    ctrl.keyDown({ code: 'ArrowRight' }, 110);
    expect(sent.at(-1)?.moveAngle).toBeUndefined();
    ctrl.predict(w, v, 100);
    expect(v.angle).toBeGreaterThan(afterLeft + 0.1); // Right turns CW (positive angle delta)
  });

  it('opt-in moveAngle 180-degree reversal near ±π seam agrees across client prediction and 4-decimal acks', () => {
    const sw = createWorld({ seed: 29, agents: 0 });
    const cw = createWorld({ seed: 29, agents: 0 });
    const sv = spawnPlayerVehicle(sw, 'seam', 'SeamCheck')!;
    const cv = cw.vehicles.find((x) => x.id === sv.id) ?? spawnPlayerVehicle(cw, 'seam', 'SeamCheck')!;
    const hy = sw.map.hwyY[1]!;
    for (const v of [sv, cv]) {
      v.px = 8.5;
      v.py = hy + 1.5;
      v.tile = { x: 8, y: hy + 1 };
      v.angle = -Math.PI / 4 - 0.0002; // right across the ±π seam from screen-left (+3π/4)
      v.speedNow = 0;
    }
    const ctrl = new InputController(
      (msg) => {
        const next = {
          up: msg.up,
          down: msg.down,
          left: msg.left,
          right: msg.right,
          boost: Boolean(msg.boost),
          moveAngle: typeof msg.moveAngle === 'number' ? msg.moveAngle : null,
        };
        applyClientInputSlice(sw, sv, { ...sv.input }, msg.dt ?? 0, next);
        ctrl.applyAck(cw, cv, {
          type: 'ack',
          seq: msg.seq,
          t: sw.t,
          x: Math.round(sv.px * 10000) / 10000,
          y: Math.round(sv.py * 10000) / 10000,
          angle: Math.round(sv.angle * 10000) / 10000,
          speedNow: Math.round(sv.speedNow * 10000) / 10000,
        });
      },
      () => true,
      () => false,
      undefined,
      () => true,
    );

    ctrl.keyDown({ code: 'ArrowLeft' }, 0);
    let maxAngleErr = 0;
    for (let now = 16; now <= 480; now += 16) {
      ctrl.predict(cw, cv, 16);
      ctrl.tick(now, false, Math.abs(cv.speedNow) > 0.001);
      maxAngleErr = Math.max(maxAngleErr, Math.abs(ctrl.errorAngle));
    }
    expect(maxAngleErr).toBeLessThan(0.01);
  });

  it('rewinds live stack sway & slip on 6-frame ack lag with zero phantom client topples or sway inflation', () => {
    const sw = createWorld({ seed: 31, agents: 0 });
    const cw = createWorld({ seed: 31, agents: 0 });
    const sv = spawnPlayerVehicle(sw, 'sway-p', 'SwayPilot', 'freerange')!;
    const cv = cw.vehicles.find((x) => x.id === sv.id) ?? spawnPlayerVehicle(cw, 'sway-p', 'SwayPilot', 'freerange')!;
    const hy = sw.map.hwyY[1]!;

    for (const [w, v] of [
      [sw, sv],
      [cw, cv],
    ] as const) {
      v.px = 8.5;
      v.py = hy + 0.5;
      v.tile = { x: 8, y: hy };
      v.angle = 0;
      v.speedNow = 0;
      const o1 = postOrder(w, { force: true })!;
      const o2 = postOrder(w, { force: true })!;
      o1.state = 'picked';
      o1.claimant = v.id;
      o2.state = 'picked';
      o2.claimant = v.id;
      v.cargo = [o1, o2];
    }

    const clientIncidents: unknown[] = [];
    cw.listeners.push((ev) => {
      if (ev.type === 'incident') clientIncidents.push(ev);
    });

    const pending: Array<{ at: number; fn: () => void }> = [];
    const ackLagMs = 100; // ~6 frames at 60 Hz
    let now = 0;
    const ctrl = new InputController(
      (msg) => {
        pending.push({
          at: now + ackLagMs / 2,
          fn: () => {
            const next = { up: msg.up, down: msg.down, left: msg.left, right: msg.right, boost: Boolean(msg.boost) };
            applyClientInputSlice(sw, sv, { ...sv.input }, msg.dt ?? 0, next);
            const slip = getVehicleSlipVel(sv);
            const hasSlip = Math.abs(slip) > 1e-3;
            const sway = sv.sway ?? 0;
            const swayVel = sv.swayVel ?? 0;
            const hasSway = Math.abs(sway) > 1e-4 || Math.abs(swayVel) > 1e-4;
            const ack = {
              type: 'ack' as const,
              seq: msg.seq,
              t: sw.t,
              x: sv.px,
              y: sv.py,
              ...(hasSlip
                ? {
                    vx: Math.cos(sv.angle) * sv.speedNow - Math.sin(sv.angle) * slip,
                    vy: Math.sin(sv.angle) * sv.speedNow + Math.cos(sv.angle) * slip,
                  }
                : {}),
              angle: sv.angle,
              speedNow: sv.speedNow,
              ...(hasSway ? { sway, swayVel } : {}),
            };
            pending.push({ at: now + ackLagMs / 2, fn: () => ctrl.applyAck(cw, cv, ack) });
          },
        });
      },
      () => true,
    );

    const held = { KeyW: false, KeyA: false, KeyD: false };
    let last = 0;
    for (now = 0; now < 2200; now += 1000 / 60) {
      const want = {
        KeyW: now > 40,
        KeyA: now % 600 > 200 && now % 600 < 360,
        KeyD: now % 600 > 420 && now % 600 < 560,
      };
      for (const code of Object.keys(held) as Array<keyof typeof held>) {
        if (want[code] !== held[code]) {
          held[code] = want[code];
          if (want[code]) ctrl.keyDown({ code }, now);
          else ctrl.keyUp({ code }, now);
        }
      }
      pending.sort((a, b) => a.at - b.at);
      while (pending.length && pending[0]!.at <= now) pending.shift()!.fn();
      if (ctrl.predicting(now, cv)) ctrl.predict(cw, cv, now - last);
      last = now;
      ctrl.tick(now, false, Math.abs(cv.speedNow) > 0.001);
    }
    // Flush final open slice and drain remaining in-flight acks so both worlds align on the exact same inputs.
    ctrl.flush(now);
    pending.sort((a, b) => a.at - b.at);
    while (pending.length) {
      const next = pending.shift()!;
      now = Math.max(now, next.at);
      next.fn();
    }

    expect(sv.cargo).toHaveLength(2);
    expect(cv.cargo).toHaveLength(2);
    expect(clientIncidents).toHaveLength(0);
    expect(Math.abs((cv.sway ?? 0) - (sv.sway ?? 0))).toBeLessThan(0.02);

    // Omitted vx/vy on ack resets any stale mispredicted client slip back to 0.
    setVehicleSlipVel(cv, 0.9);
    reconcilePredictedVehicle(
      cw,
      cv,
      { type: 'ack', seq: ctrl.seq + 1, t: sw.t, x: sv.px, y: sv.py, angle: sv.angle, speedNow: sv.speedNow },
      [],
      null,
    );
    expect(getVehicleSlipVel(cv)).toBe(0);
  });

  it('keeps a driving direction active until all alias keys for that direction are released', () => {
    const sent: InputMessage[] = [];
    const ctrl = new InputController((m) => sent.push(m), () => true);

    expect(ctrl.keyDown({ code: 'KeyW' }, 0)).toBe(true);
    expect(ctrl.held.up).toBe(true);
    expect(sent).toHaveLength(1);

    // Pressing ArrowUp while KeyW is held does not double-send, and releasing ArrowUp keeps up held
    expect(ctrl.keyDown({ code: 'ArrowUp' }, 20)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(ctrl.keyUp({ code: 'ArrowUp' }, 40)).toBe(true);
    expect(ctrl.held.up).toBe(true);
    expect(sent).toHaveLength(1);

    // Releasing KeyW finally releases up and sends the release frame
    expect(ctrl.keyUp({ code: 'KeyW' }, 60)).toBe(true);
    expect(ctrl.held.up).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.up).toBe(false);
  });

  it('styles #dash .hint-key and .meter.boost buttons without native browser button chrome', () => {
    const cssPath = resolve(import.meta.dirname, '../src/styles.css');
    const css = readFileSync(cssPath, 'utf8');
    const hintKeyMatch = css.match(/#dash\s+\.hint-key\s*\{([^}]*)\}/);
    expect(hintKeyMatch).not.toBeNull();
    const hintKeyBody = hintKeyMatch![1]!;
    expect(hintKeyBody).toContain('appearance: none');
    expect(hintKeyBody).toContain('background: transparent');
    expect(hintKeyBody).toContain('font: inherit');
    expect(hintKeyBody).toContain('border-radius: 8px');
    expect(hintKeyBody).toContain('cursor: pointer');
    expect(css).toContain('#dash .hint-key > span { text-box: trim-both cap alphabetic; }');
    expect(css).toContain('#dash .hint-key:hover');
  });

  it('shows the driving keys legend (WASD / E) left of Boost in #dash, with a ? Controls shortcut', () => {
    const dash = readFileSync(resolve(import.meta.dirname, '../src/ui/dash.ts'), 'utf8');
    const css = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
    expect(dash).toContain("root.replaceChildren(battery, driveKeys, boost, hints)");
    expect(dash).toContain("legend(['WASD'], 'Drive'");
    expect(dash).toContain("legend(['E'], 'Pick / Drop'");
    expect(dash).toContain("'data-role': 'all-controls'");
    expect(dash).toContain('actions.showHelp(true)');
    expect(css).toMatch(/#dash \.drive-keys \{[^}]*display: flex/);
  });

  it('enforces button, pill, and segmented-control QA invariants across help.ts, agentDesigner.ts, and styles.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
    const help = readFileSync(resolve(import.meta.dirname, '../src/ui/help.ts'), 'utf8');
    const ad = readFileSync(resolve(import.meta.dirname, '../src/ui/agentDesigner.ts'), 'utf8');

    // Intro "How the AI works" / "How to Play" buttons use .btn pill styling (never .textlink underline inside a bordered box)
    expect(help).toContain("button('🧠 How the AI works', 'btn intro-ai-link'");
    expect(help).toContain("button('← How to Play', 'btn intro-back-link'");
    expect(help).not.toContain('textlink intro-ai-link');
    expect(help).not.toContain('textlink intro-back-link');
    expect(css).toMatch(/\.intro-tabs\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;/);
    expect(css).toMatch(/\.intro-ai-link,\s*\.intro-back-link\s*\{[^}]*text-decoration:\s*none;[^}]*border-radius:\s*999px;/);

    // Core button primitives support both .on/.active and .small/.sm and .drive/.primary aliases
    expect(css).toContain('.btn.on, .btn.active');
    expect(css).toContain('.btn.drive, .btn.primary');
    expect(css).toContain('.btn.small, .btn.sm');
    expect(css).toContain('.seg-btn.on, .seg-btn.active, .seg-btn.current');

    // Co-Pilot & Agent Designer classes exist in styles.css and sync both .active/.on + aria-pressed
    expect(css).toContain('.ad-persona-chip');
    expect(css).toContain('.ad-choice-pill');
    expect(css).toContain('.ad-intent-pill');
    expect(ad).toContain("b.classList.toggle('active', on)");
    expect(ad).toContain("b.classList.toggle('on', on)");
    expect(ad).toContain("b.setAttribute('aria-pressed', String(on))");

    // Run capsule mode button suppresses hover highlight and pointer cursor when disabled on Run 1
    expect(css).toContain('#run button.seg:not(:disabled):hover');
    expect(css).toContain('#run button.seg:disabled { cursor: default; }');
  });
});

describe('HUD panels, contract keying, clock display, and event log ordering', () => {
  class FakeText {
    constructor(public raw: string) {}
    get textContent(): string { return this.raw; }
    set textContent(v: string) { this.raw = String(v); }
  }

  class FakeEl {
    tagName: string;
    id = '';
    className = '';
    title = '';
    disabled = false;
    hidden = false;
    inert = false;
    children: Array<FakeEl | FakeText> = [];
    private attrs = new Map<string, string>();
    private listeners = new Map<string, Array<(ev: unknown) => void>>();
    readonly style = { props: new Map<string, string>(), setProperty(k: string, v: string) { this.props.set(k, v); } };
    readonly dataset: Record<string, string>;
    readonly classList: { contains: (c: string) => boolean; add: (c: string) => void; remove: (c: string) => void; toggle: (c: string, f?: boolean) => boolean };

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
      const self = this;
      const k = (p: string) => `data-${p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
      this.dataset = new Proxy({} as Record<string, string>, {
        set: (_t, p: string, val: string) => (self.attrs.set(k(p), String(val)), true),
        get: (_t, p: string) => self.attrs.get(k(p)),
      });
      const classes = () => new Set(self.className.split(/\s+/).filter(Boolean));
      this.classList = {
        contains: (c) => classes().has(c),
        add: (c) => { const s = classes(); s.add(c); self.className = [...s].join(' '); },
        remove: (c) => { const s = classes(); s.delete(c); self.className = [...s].join(' '); },
        toggle: (c, f) => { const next = f ?? !classes().has(c); next ? self.classList.add(c) : self.classList.remove(c); return next; },
      };
    }

    get textContent(): string { return this.children.map((c) => c.textContent).join(''); }
    set textContent(v: string) { this.children = v ? [new FakeText(String(v))] : []; }
    setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)); }
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    append(...nodes: Array<FakeEl | FakeText | string>): void { for (const n of nodes) this.children.push(typeof n === 'string' ? new FakeText(n) : n); }
    replaceChildren(...nodes: Array<FakeEl | FakeText | string>): void { this.children = []; this.append(...nodes); }
    addEventListener(type: string, fn: (ev: unknown) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    click(): void { for (const fn of this.listeners.get('click') ?? []) fn({ target: this, preventDefault() {} }); }
    queryAll(pred: (el: FakeEl) => boolean): FakeEl[] {
      const out: FakeEl[] = [];
      const walk = (n: FakeEl | FakeText) => { if (n instanceof FakeEl) { if (pred(n)) out.push(n); n.children.forEach(walk); } };
      walk(this);
      return out;
    }
  }

  function withFakeDom<T>(fn: () => Promise<T>): Promise<T> {
    const prev = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      createTextNode: (text: string) => new FakeText(text),
    };
    return fn().finally(() => { (globalThis as Record<string, unknown>).document = prev; });
  }

  it('formats clock lines, time-of-day, shift countdowns, and Blitz timers', async () => {
    const { clockLine, timeOfDay, shiftLeft, DASH } = await import('../src/ui/format.js');
    const { formatBlitzRemaining } = await import('../src/ui/commandBar.js');
    const { kpiView } = await import('../src/ui/kpiBar.js');
    const { ClientStore } = await import('../src/state.js');

    expect(clockLine(0)).toBe('Day 1 · 06:00 · Shift A');
    expect(timeOfDay(0)).toBe('06:00');
    expect(clockLine(2 * 1440 + 5 * 60 + 12)).toBe('Day 3 · 11:12 · Shift A');
    expect(timeOfDay(2 * 1440 + 5 * 60 + 12)).toBe('11:12');
    expect(shiftLeft(0)).toBe('8:00');
    expect(shiftLeft(479)).toBe('0:01');
    expect(formatBlitzRemaining({ runMode: 'blitz', runStartedAt: 100, runEndsAt: 280 }, 220)).toBe('01:00');
    expect(formatBlitzRemaining({ runMode: 'blitz', runStartedAt: 100, runEndsAt: 280 }, 290)).toBe('00:00');
    expect(formatBlitzRemaining({ runMode: 'blitz', runStartedAt: null, runEndsAt: null }, 0)).toBe('03:00');

    const store = new ClientStore();
    expect(kpiView(store, 0).clock).toBe(DASH);
    store.welcomed = true;
    store.world.t = 2 * 1440 + 5 * 60 + 12;
    expect(kpiView(store, 0).clock).toBe('Day 3 · 11:12 · Shift A');
  });

  it('keys contract hands by player clientId (not vid) across welcome, delta, and mounted #contracts', () =>
    withFakeDom(async () => {
      const { ClientStore } = await import('../src/state.js');
      const { mountContracts } = await import('../src/ui/contracts.js');
      const w = createWorld({ seed: 5, siteId: 'den-1' });
      const v = spawnPlayerVehicle(w, 'client-abc', 'PlayerOne')!;
      const store = new ClientStore();
      const myHand = {
        cards: [{ id: 'c1', type: 'deliver', title: 'Fast Haul', desc: 'Deliver 4', progress: 2, goal: 4, pts: 40, status: 'active', starter: true }],
        offer: [{ id: 'o1', type: 'deliver', title: 'Rush Pack', desc: 'Pick 1', progress: 0, goal: 2, pts: 30, status: 'offer', starter: false }],
        pick: 1,
      };
      const vidHand = { cards: [{ id: 'wrong', type: 'deliver', title: 'Wrong Key', desc: '', progress: 1, goal: 1, pts: 99, status: 'active', starter: true }], offer: null, pick: null };
      const snap = serialize(w) as unknown as Record<string, unknown>;
      snap.cards = { 'client-abc': myHand, [v.id]: vidHand, 'ai-1': vidHand };
      store.applyWelcome({ type: 'welcome', you: { clientId: 'client-abc', name: 'PlayerOne', vid: v.id, role: 'driver', siteId: 'den-1' }, snapshot: snap as never });

      expect(store.myHand()?.cards[0]?.id).toBe('c1');
      const root = new FakeEl('section');
      const mod = mountContracts(root as unknown as HTMLElement, { store, actions: { refresh: () => mod.update(), keepCards: () => {} } as never });
      mod.update();
      expect(root.hidden).toBe(false);
      expect(root.textContent).toContain('Fast Haul');
      expect(root.textContent).not.toContain('Wrong Key');
      expect(root.queryAll((e) => e.classList.contains('ct-bar'))[0]?.queryAll((e) => e.classList.contains('on'))).toHaveLength(2);
      expect(root.queryAll((e) => e.getAttribute('data-role') === 'replacement-offer')).toHaveLength(1);

      store.applyDelta({
        type: 'delta',
        t: w.t + 1,
        vehicles: [],
        events: [],
        hands: { 'client-abc': { ...myHand, cards: [{ ...myHand.cards[0]!, progress: 4, status: 'done' }], offer: null, pick: null } as never },
      });
      mod.update();
      expect(root.textContent).toContain('✓ Fast Haul');
      expect(root.queryAll((e) => e.getAttribute('data-role') === 'replacement-offer')).toHaveLength(0);

      // Empty delta.hands clears stale own hand while preserving AI hands.
      store.applyDelta({ type: 'delta', t: w.t + 2, vehicles: [], events: [], hands: {} });
      expect(store.myHand()).toBeNull();
      expect(store.world.cards['ai-1']).toBeDefined();
    }));

  it('renders and updates collapsible HUD panels, floor KPI strip, and run capsule', () =>
    withFakeDom(async () => {
      const { createPanel, AUTO_COLLAPSE_WIDTH, panelStorageKey } = await import('../src/ui/panel.js');
      const { mountFloorView } = await import('../src/ui/floorView.js');
      const { mountRunCapsule } = await import('../src/ui/runCapsule.js');
      const { ClientStore } = await import('../src/state.js');

      const mem = new Map<string, string>();
      const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
      let width = 1600;
      const panel = createPanel(
        { id: 'testHud', title: 'Fleet', zone: 'left', defaultState: 'open', hotkey: 'B', summary: () => '12 active', storage, viewportWidth: () => width },
        new FakeEl('div') as unknown as HTMLElement,
      );
      expect(panel.isOpen()).toBe(true);
      expect(panel.header.getAttribute('aria-expanded')).toBe('true');

      width = AUTO_COLLAPSE_WIDTH - 10;
      panel.onViewportResize();
      expect(panel.state()).toBe('collapsed');
      expect(panel.root.queryAll((e) => e.classList.contains('panel-summary'))[0]?.textContent).toBe('12 active');

      panel.toggle(true); // user override persists and ignores future auto-collapse
      expect(JSON.parse(mem.get(panelStorageKey('testHud'))!)).toEqual({ state: 'open', user: true });
      panel.onViewportResize();
      expect(panel.isOpen()).toBe(true);

      const store = new ClientStore();
      const w = createWorld({ seed: 9, siteId: 'den-1' });
      const v = spawnPlayerVehicle(w, 'p-hud', 'HudDriver')!;
      Object.assign(v, { runMode: 'blitz', runStartedAt: 0, runEndsAt: 180, runPts: 85, streak: 3 });
      store.applyWelcome({ type: 'welcome', you: { clientId: 'p-hud', name: 'HudDriver', vid: v.id, role: 'driver', siteId: 'den-1' }, snapshot: serialize(w) as never });
      store.setConn('open');

      const [kpis, banner, feed, runEl] = ['div', 'div', 'div', 'div'].map((t) => new FakeEl(t));
      const ctx = { store, actions: { driveFromFloor: () => {}, panTo: () => {}, select: () => {}, follow: () => {}, setRunMode: () => {} } as never };
      const floorView = mountFloorView(kpis as unknown as HTMLElement, banner as unknown as HTMLElement, feed as unknown as HTMLElement, ctx);
      const runCap = mountRunCapsule(runEl as unknown as HTMLElement, ctx);

      floorView.update();
      runCap.update();
      expect(kpis.hidden).toBe(true);
      expect(runEl.hidden).toBe(false);
      expect(runEl.textContent).toContain('03:00');
      expect(runEl.textContent).toContain('85');
      expect(runEl.textContent).toContain('🔥3');

      store.world.vehicles = store.world.vehicles.map((x) => (x.id === v.id ? { ...x, human: false } : x));
      store.world.t = 75;
      store.world.day.shipped = 7;
      store.world.day.onTime = 7;
      floorView.update();
      runCap.update();
      expect(runEl.hidden).toBe(true);
      expect(kpis.hidden).toBe(false);
      expect(kpis.queryAll((e) => e.classList.contains('clock'))[0]?.textContent).toBe('Day 1 · 07:15 · Shift A');
      expect(kpis.textContent).toContain('100%');
    }));

  it('orders incoming events newest-first in store, Events drawer tab, and live floor feed', () =>
    withFakeDom(async () => {
      const { ClientStore, EVENT_CAP } = await import('../src/state.js');
      const { mountDrawer } = await import('../src/ui/drawer.js');
      const { mountFloorView, FEED_MAX } = await import('../src/ui/floorView.js');

      const w = createWorld({ seed: 12, siteId: 'den-1' });
      const store = new ClientStore();
      store.applyWelcome({ type: 'welcome', you: { clientId: 'spec-1', name: 'Watcher', vid: null, role: 'spectator', siteId: 'den-1' }, snapshot: serialize(w) as never });

      const [drawerEl, kpis, banner, feed] = ['aside', 'div', 'div', 'div'].map((t) => new FakeEl(t));
      const ctx = { store, actions: { setDrawer: () => {}, showLeaderboardModal: () => {}, select: () => {}, panTo: () => {}, follow: () => {}, driveFromFloor: () => {} } as never };
      const drawer = mountDrawer(drawerEl as unknown as HTMLElement, ctx);
      const floorView = mountFloorView(kpis as unknown as HTMLElement, banner as unknown as HTMLElement, feed as unknown as HTMLElement, ctx);
      floorView.update();

      store.ui.drawerOpen = true;
      store.ui.drawerTab = 'events';
      store.applyDelta({
        type: 'delta',
        t: w.t + 10,
        vehicles: [],
        events: [
          { t: 10, type: 'truck', text: 'Truck #1 arrived' },
          { t: 20, type: 'deliver', text: 'Pallet delivered' },
          { t: 30, type: 'incident', text: 'Aisle bump' },
          { t: 40, type: 'rush', text: 'Rush wave started' },
          { t: 45, type: 'decision', text: 'Internal AI choice' },
        ] as never,
      });
      drawer.update();
      floorView.update();

      expect(store.events.slice(0, 5).map((e) => e.text)).toEqual([
        'Internal AI choice', 'Rush wave started', 'Aisle bump', 'Pallet delivered', 'Truck #1 arrived',
      ]);
      expect(drawerEl.queryAll((e) => e.classList.contains('log-row')).slice(0, 2).map((r) => r.textContent)).toEqual([
        '06:45 ● Internal AI choice',
        '06:40 ● Rush wave started',
      ]);

      const feedItems = feed.queryAll((e) => e.getAttribute('data-role') === 'feed-item');
      expect(feedItems).toHaveLength(FEED_MAX);
      expect(feedItems.map((b) => b.textContent)).toEqual(['Rush wave started', 'Aisle bump', 'Pallet delivered']);

      const flood = Array.from({ length: EVENT_CAP + 20 }, (_, i) => ({ t: 100 + i, type: 'truck', text: `Bulk-${i}` }));
      store.applyDelta({ type: 'delta', t: 300, vehicles: [], events: flood as never });
      expect(store.events).toHaveLength(EVENT_CAP);
      expect(store.events[0]?.text).toBe(`Bulk-${EVENT_CAP + 19}`);
    }));
});


