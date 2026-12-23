/** 3D vehicle models (AGV / counterbalance / reach / speedster) ported from the mock's vehicleParts/drawVehicle. */
import { getCosmeticItem } from '@warehouse/protocol';
import { BOOST_COLLISION_SPEED, type Vehicle } from '@warehouse/sim';
import { isoDepth } from './iso.js';
import type { Pose } from './motion.js';
import type { Painter } from './painter.js';
import { cargoPrims, teamColor } from './scenery.js';
import { forkHeightM, isoZ, ISO_PX_PER_M, TILE_M } from './liftGeometry.js';
import type { WheelMotion } from './wheels.js';

/**
 * Semantic tag for every part, so renderers can re-style parts by meaning instead of by colour /
 * size (e.g. the Cab View splits the mast into rails, hides the overhead guard, ghosts the hood).
 */
export type PartRole =
  | 'wheel'
  | 'hub'
  | 'lug'
  | 'chassis'
  | 'body'
  | 'trim'
  | 'counterweight'
  | 'bumper'
  | 'seat'
  | 'console'
  | 'guardPost'
  | 'guardRoof'
  | 'mast'
  | 'mastTie'
  | 'liftCylinder'
  | 'backrest'
  | 'fork'
  | 'forkTip'
  | 'leg'
  | 'skirt'
  | 'sensor'
  | 'light'
  | 'beacon'
  | 'brake'
  | 'operator'
  | 'cargo';

export interface Part {
  cx: number;
  cy: number;
  /** Box: length along the heading (tiles). Wheel: tyre diameter (tiles). */
  len: number;
  /** Box: width across the heading (tiles). Wheel: tread width (tiles). */
  wid: number;
  /** Bottom / height in iso-px. Wheels are drawn taller than true scale in iso for readability. */
  z0: number;
  h: number;
  hex: string;
  /** Optional per-part opacity (0..1), e.g. translucent fragile cargo glass panels. */
  alpha?: number;
  role?: PartRole;
  /**
   * `wheel` = cylinder whose axle runs across the heading; `cyl` = upright cylinder of diameter
   * `len` (carried cargo); default is an oriented box.
   */
  shape?: 'box' | 'wheel' | 'cyl';
  /** Yaw relative to the vehicle heading (rad), e.g. a steered wheel. */
  yaw?: number;
  /** Body pitch (rad, + = nose down) for renderers that can tilt boxes (the 3D Cab View). */
  pitch?: number;
  /** Body lateral roll (rad, + = lean toward +y lateral normal) for renderers that can tilt boxes. */
  roll?: number;
  /** Wheels only: true axle height in metres (the 3D Cab View draws true-scale round tyres). */
  axleM?: number;
}

export interface VehiclePartsOptions {
  /** Wheel roll / steer state (see `WheelOdometer`); wheels sit straight and still without it. */
  motion?: WheelMotion;
  /** Emit a rotating rim marker on each hub (3D only: sub-pixel in iso). */
  lugs?: boolean;
  /** Optional per-tier stack lean (Floor Trials / live sway): bends the carried stack and tints a tipping top pallet. */
  lean?: CargoLean;
  /** Optional 0..1 eased pickup slide-in progress for the top carried pallet (`1` = settled). */
  cargoPop?: number;
}

/** Collapsed (fully lowered) mast height in iso-px for counterbalance trucks. */
export const MAST_COLLAPSED_COUNTERBALANCE = 18;
/** Collapsed (fully lowered) mast height in iso-px for reach / turret trucks. */
export const MAST_COLLAPSED_REACH = 20;
/** Fork carriage backrest height (iso-px) plus the clearance the inner mast keeps above it. */
const CARRIAGE_TOP_CLEARANCE = 5.5 + 1.5;
/** True-scale iso-px per tile of height (1 tile = TILE_M metres). */
const PX_PER_TILE = TILE_M * ISO_PX_PER_M;
/**
 * Iso draws everything vertically compressed (6.5 px/m vs ~24 px/m across the floor), so a
 * true-scale tyre would read as a sliver. Wheels get this extra vertical stretch in iso only.
 */
export const WHEEL_ISO_STRETCH = 1.6;
/** Carried pallets are drawn smaller than floor pallets so they fit between mast and fork tips. */
const CARRIED_XY = 0.66;
const CARRIED_Z = 0.8;

/** Top of the telescoping mast (iso-px): stays collapsed until the carriage needs to rise past it. */
export function mastTopZ(forkZ: number, collapsed: number): number {
  return Math.max(collapsed, forkZ + CARRIAGE_TOP_CLEARANCE);
}

export type ModelKind = 'agv' | 'reach' | 'counterbalance';

/** Map the sim's vehicle types and optional chassis class onto the three base models. */
export function modelOf(type: string | undefined, chassis?: string): ModelKind {
  if (type === 'agv') return 'agv';
  if (chassis === 'speedster' || chassis === 'counterbalance') return 'counterbalance';
  if (chassis === 'reach' || type === 'reach' || type === 'turret') return 'reach';
  return 'counterbalance';
}

const TYRE = '#111827';
const RIM = '#CBD5E1';
const RIM_MARK = '#F59E0B';
const STEEL_DARK = '#1E293B';
const STEEL = '#334155';
const STEEL_MID = '#475569';
const HAZARD = '#FBBF24';

/** Lateral lean (tiles) per stacked pallet at |sway| = 1. */
export const CARGO_SWAY_LEAN = 0.1;
/** Stack height per carried pallet (iso-px). */
export const CARGO_TIER_Z = 13;
const WARN_RED = '#EF4444';

/**
 * Carried-stack lean (Floor Trials). `tiers[k]` is the signed lateral offset (tiles, + = vehicle's
 * left-hand normal) of the k-th pallet boundary: `tiers[0]` is the forks, `tiers[n]` the top of the
 * stack. `warn` (0..1) tints the top pallet red as the load nears tipping.
 */
export interface CargoLean {
  tiers: readonly number[];
  warn: number;
}

/** Linear blend of two #RRGGBB colours, returned as #RRGGBB (so `shade()` can still parse it). */
export function mixHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const na = parseInt(a.slice(1), 16);
  const nb = parseInt(b.slice(1), 16);
  let out = 0;
  for (const sh of [16, 8, 0]) {
    const ca = (na >> sh) & 255;
    const cb = (nb >> sh) & 255;
    out |= Math.round(ca + (cb - ca) * k) << sh;
  }
  return `#${out.toString(16).padStart(6, '0')}`;
}

/** Lateral offset at a fraction (0 = base, 1 = top) through pallet `i` of a leaning stack. */
export function leanAt(lean: CargoLean | undefined, i: number, frac: number): number {
  if (!lean) return 0;
  const a = lean.tiers[i] ?? 0;
  const b = lean.tiers[i + 1] ?? a;
  const f = Math.max(0, Math.min(1, frac));
  return a + (b - a) * f;
}

export function vehicleParts(
  v: Vehicle,
  p: Pose,
  nowMs: number,
  siteId = 'den-1',
  includeCargo = true,
  camRot = 0,
  optsOrLean: VehiclePartsOptions | CargoLean = {},
): Part[] {
  const opts: VehiclePartsOptions = 'tiers' in optsOrLean ? { lean: optsOrLean } : optsOrLean;
  const lean = opts.lean;
  const ca = Math.cos(p.a);
  const sa = Math.sin(p.a);
  const team = teamColor(v);
  const liveryHex =
    (v.cosmetics?.livery && getCosmeticItem('livery', v.cosmetics.livery)?.hex) || team;
  const hatHex =
    (v.cosmetics?.hat && getCosmeticItem('hat', v.cosmetics.hat)?.hex) || '#334155';
  const beaconItem = v.cosmetics?.beacon ? getCosmeticItem('beacon', v.cosmetics.beacon) : undefined;
  const beaconOnHex = beaconItem?.hex ?? '#FBBF24';
  const beaconOffHex = beaconItem?.hex ? mixHex(beaconItem.hex, '#111827', 0.6) : '#92400E';
  const parts: Part[] = [];
  const model = modelOf(v.type, v.chassis);
  const speedster = model === 'counterbalance' && v.chassis === 'speedster';
  const travel = opts.motion?.travel ?? 0;
  const steer = opts.motion?.steer ?? 0;
  const cargoPop =
    opts.cargoPop !== undefined && Number.isFinite(opts.cargoPop)
      ? Math.max(0, Math.min(1, opts.cargoPop))
      : 1;
  const add = (
    ox: number,
    oy: number,
    len: number,
    wid: number,
    z0: number,
    h: number,
    hex: string,
    role: PartRole,
    yaw?: number,
  ) =>
    parts.push({
      cx: p.x + ca * ox - sa * oy,
      cy: p.y + sa * ox + ca * oy,
      len,
      wid,
      z0,
      h,
      hex,
      role,
      ...(yaw !== undefined && Math.abs(yaw) > 1e-4 ? { yaw } : {}),
    });

  /**
   * Tyre + rim (+ optional rotating rim marker). `d` is the true tyre diameter in tiles; iso
   * heights get `WHEEL_ISO_STRETCH`, the Cab View uses `axleM` for a true-scale round wheel.
   */
  const wheel = (ox: number, oy: number, d: number, tread: number, yaw = 0, rimHex = RIM) => {
    const cx = p.x + ca * ox - sa * oy;
    const cy = p.y + sa * ox + ca * oy;
    const axleM = (d * TILE_M) / 2;
    const hIso = d * PX_PER_TILE * WHEEL_ISO_STRETCH;
    parts.push({ cx, cy, len: d, wid: tread, z0: 0, h: hIso, hex: TYRE, role: 'wheel', shape: 'wheel', yaw, axleM });
    const dr = d * 0.56;
    const hr = dr * PX_PER_TILE * WHEEL_ISO_STRETCH;
    parts.push({
      cx,
      cy,
      len: dr,
      wid: tread + 0.016,
      z0: (hIso - hr) / 2,
      h: hr,
      hex: rimHex,
      role: 'hub',
      shape: 'wheel',
      yaw,
      axleM,
    });
    if (opts.lugs) {
      // Marker on the outboard rim face, rolling with distance travelled (true scale, 3D only).
      const phi = -travel / (d / 2);
      const r = (dr / 2) * 0.7;
      const fx = Math.cos(phi) * r;
      const lat = Math.sign(oy || 1) * (tread / 2 + 0.014);
      const cy2 = Math.cos(yaw);
      const sy2 = Math.sin(yaw);
      const lx = ox + cy2 * fx - sy2 * lat;
      const ly = oy + sy2 * fx + cy2 * lat;
      const zPx = (axleM + Math.sin(phi) * r * TILE_M) * ISO_PX_PER_M;
      const sz = 0.05 * TILE_M * ISO_PX_PER_M;
      parts.push({
        cx: p.x + ca * lx - sa * ly,
        cy: p.y + sa * lx + ca * ly,
        len: 0.05,
        wid: 0.012,
        z0: zPx - sz / 2,
        h: sz,
        hex: RIM_MARK,
        role: 'lug',
        yaw,
      });
    }
  };

  const fork = Number.isFinite(v.fork) ? v.fork : 0;
  const forkZ = isoZ(forkHeightM(fork)); // blade bottom, shared with rack beams (liftGeometry)
  const cargo = includeCargo ? (v.cargo ?? []) : [];
  /** Carried loads: the shared `cargoPrims` model, scaled to sit on the forks, stacked upward. */
  const cargoAt = (ox: number, z: number) => {
    let zz = z;
    cargo.forEach((o, i) => {
      const { prims, height } = cargoPrims(o, siteId);
      const tierH = height * CARRIED_Z;
      const isTop = i === cargo.length - 1;
      const warn = isTop && lean ? lean.warn : 0;
      const popRem = isTop && cargoPop < 1 ? 1 - cargoPop : 0;
      // Fixed flash rate: scaling the sine's period by `warn` made its phase (nowMs / period) leap
      // every frame as the lean changed, so the load strobed randomly instead of pulsing.
      const flash = warn > 0 ? warn * (0.7 + 0.3 * Math.sin(nowMs / 75)) : 0;
      for (const q of prims) {
        const partZ0 = Math.max(0, zz + q.z0 * CARRIED_Z - popRem * 3.0);
        const partH = q.h * CARRIED_Z;
        const frac = tierH > 0 ? (q.z0 * CARRIED_Z + partH / 2) / tierH : 0;
        const lx = ox + q.x * CARRIED_XY + popRem * 0.30;
        const ly = q.y * CARRIED_XY + leanAt(lean, i, frac);
        const part: Part = {
          cx: p.x + ca * lx - sa * ly,
          cy: p.y + sa * lx + ca * ly,
          len: q.w * CARRIED_XY,
          wid: q.d * CARRIED_XY,
          z0: partZ0,
          h: partH,
          hex: flash > 0 ? mixHex(q.hex, WARN_RED, flash) : q.hex,
          role: 'cargo',
        };
        if (q.alpha !== undefined && q.alpha < 1) part.alpha = q.alpha;
        if (q.kind === 'cyl') part.shape = 'cyl';
        parts.push(part);
      }
      zz += tierH;
    });
  };

  /** Telescoping mast: twin rails per stage plus a tie bar across each stage's top. */
  const mast = (x: number, wid: number, base: number) => {
    const top = mastTopZ(forkZ, base);
    const rail = (dx: number, w: number, z0: number, h: number, hex: string) => {
      for (const sy of [-1, 1]) add(x + dx, sy * w, 0.07, 0.05, z0, h, hex, 'mast');
      add(x + dx, 0, 0.05, w * 2 + 0.05, z0 + h - 1.4, 1.4, hex, 'mastTie');
    };
    const half = wid / 2 - 0.05;
    rail(0, half, 0, base, STEEL);
    // Inner stage: same length as the outer one, slid up so its top meets the carriage
    // (previously a fixed 32/40 iso-px slab towered over the truck even with the forks down).
    if (top > base + 0.25) rail(0.012, half - 0.035, top - base, base, '#3B4A61');
    add(x - 0.02, 0, 0.05, 0.05, 2, top - 4, '#CBD5E1', 'liftCylinder');
    // Fork carriage: backrest plate + high-vis load-backrest bar.
    add(x + 0.04, 0, 0.04, wid - 0.06, forkZ, 5.5, STEEL_DARK, 'backrest');
    add(x + 0.045, 0, 0.03, wid - 0.04, forkZ + 4.6, 1.0, HAZARD, 'backrest');
    // Blades stop where the tips begin (overlapping coplanar boxes z-fight in the Cab View).
    for (const sy of [-1, 1]) {
      add(x + 0.18, sy * 0.12, 0.34, 0.06, forkZ, 2, STEEL_MID, 'fork');
      add(x + 0.39, sy * 0.12, 0.08, 0.06, forkZ, 2, '#F59E0B', 'forkTip'); // high-vis fork tips
    }
  };

  if (model === 'agv') {
    // Differential-drive AGV: dark skirt, two centre drive wheels just proud of the body.
    for (const sy of [-1, 1]) wheel(0, sy * 0.262, 0.2, 0.05, 0, '#64748B');
    add(0, 0, 0.9, 0.5, 0.6, 1.4, STEEL_DARK, 'skirt');
    add(0, 0, 0.9, 0.52, 1.8, 5.7, '#E2E8F0', 'body');
    add(0, 0, 0.84, 0.46, 7.5, 1.6, liveryHex, 'trim');
    for (const sy of [-1, 1]) add(0, sy * 0.262, 0.56, 0.008, 4.6, 0.8, '#38BDF8', 'light'); // status strip
    for (const sx of [-1, 1]) add(sx * 0.455, 0, 0.02, 0.5, 2.2, 1.5, HAZARD, 'bumper');
    add(0.38, 0, 0.1, 0.3, 7.5, 5, STEEL, 'sensor'); // LiDAR sensor bar
    add(0.41, 0, 0.06, 0.22, 9.2, 1.6, '#38BDF8', 'sensor'); // LiDAR optical lens
    cargoAt(-0.02, 9.2);
  } else {
    const reach = model === 'reach';
    const wid = reach ? 0.38 : 0.48;
    // Subtle operator turn lean into corners & shoulder-check look-back when reversing (purely visual).
    const opLeanY = Math.max(-0.045, Math.min(0.045, -steer * 0.08));
    const reverseLook = Math.max(-1, Math.min(1, opts.motion?.reverseLook ?? 0));
    const revMag = Math.abs(reverseLook);
    const opHeadYaw = reverseLook * 0.65;
    const opHeadBackX = -revMag * 0.025;
    const opHeadSideY = reverseLook * 0.032;
    if (reach) {
      // Narrow-aisle reach truck: straddle legs with load wheels, steered rear drive wheel + caster.
      for (const sy of [-1, 1]) {
        add(0.2, sy * 0.2, 0.52, 0.06, 0.4, 1.8, STEEL_DARK, 'leg');
        add(0.455, sy * 0.2, 0.02, 0.065, 0.4, 1.8, HAZARD, 'leg');
        wheel(0.38, sy * 0.2, 0.12, 0.05);
      }
      wheel(-0.28, -0.07, 0.26, 0.09, -steer);
      wheel(-0.28, 0.12, 0.15, 0.06);
      add(-0.12, 0, 0.5, wid - 0.012, 2.4, 7.6, '#94A3B8', 'body'); // inset: no coplanar faces with the counterweight
      add(-0.12, 0, 0.5, wid + 0.01, 7.2, 0.9, liveryHex, 'trim');
      add(-0.36, 0, 0.24, wid, 2.4, 9.6, liveryHex, 'counterweight');
      add(-0.485, 0, 0.012, wid - 0.04, 3.4, 1.2, HAZARD, 'bumper');
      // Chase-Cam rear personality: recessed cooling louvers, callsign plate trim, dual tail/brake light bars.
      add(-0.484, 0, 0.008, 0.21, 7.5, 3.2, STEEL_DARK, 'trim');
      for (const lz of [7.9, 8.9, 9.9]) {
        add(-0.491, 0, 0.008, 0.18, lz, 0.45, STEEL_MID, 'trim');
      }
      add(-0.484, 0, 0.008, 0.16, 5.1, 1.6, STEEL_DARK, 'trim');
      add(-0.490, 0, 0.006, 0.13, 5.35, 1.1, '#E2E8F0', 'trim');
      for (const sy of [-1, 1]) {
        add(-0.484, sy * 0.135, 0.010, 0.064, 5.8, 3.4, STEEL_DARK, 'trim');
        add(
          -0.493,
          sy * 0.135,
          v.braking ? 0.016 : 0.010,
          0.044,
          6.2,
          2.6,
          v.braking ? '#EF4444' : '#991B1B',
          'brake',
        );
      }
      add(-0.1, 0, 0.3, 0.3, 10, 6, '#64748B', 'console');
      add(-0.1, 0, 0.2, 0.22, 10, 4.5, '#0F172A', 'seat');
      // 3-box stylized seated operator (hi-vis vest torso, head, cosmetic hard hat)
      add(-0.14, opLeanY * 0.6 + opHeadSideY * 0.35, 0.12, 0.16, 13.5, 5.0, '#84CC16', 'operator');
      add(-0.13 + opHeadBackX, opLeanY + opHeadSideY, 0.095, 0.095, 18.5, 2.6, '#E5B887', 'operator', opHeadYaw);
      add(-0.125 + opHeadBackX, opLeanY + opHeadSideY, 0.13, 0.12, 21.1, 2.0, hatHex, 'operator', opHeadYaw);
      for (const sy of [-1, 1]) add(-0.3, sy * 0.16, 0.04, 0.04, 12, 12, STEEL, 'guardPost');
      add(-0.16, 0, 0.34, 0.36, 24, 1.6, STEEL_MID, 'guardRoof');
    } else {
      // Counterbalance: big front drive tyres under the mast, smaller rear steer tyres.
      for (const sy of [-1, 1]) {
        wheel(0.22, sy * 0.25, 0.36, 0.11);
        wheel(-0.27, sy * 0.225, 0.28, 0.09, -steer);
      }
      add(-0.04, 0, 0.72, wid - 0.08, 1.2, 2.4, STEEL_MID, 'chassis');
      add(-0.04, 0, 0.66, wid - 0.012, 3.4, 6.6, '#94A3B8', 'body'); // inset: no coplanar faces with the counterweight
      add(-0.04, 0, 0.6, wid + 0.012, 8.2, 1.0, liveryHex, 'trim');
      add(-0.36, 0, 0.26, wid, 3, 13, liveryHex, 'counterweight'); // counterweight carries the livery/team colour
      add(-0.495, 0, 0.012, wid - 0.06, 4.2, 1.4, HAZARD, 'bumper');
      // Chase-Cam rear personality: recessed cooling louvers, callsign plate trim, dual tail/brake light bars.
      add(-0.494, 0, 0.008, 0.27, 9.6, 4.6, STEEL_DARK, 'trim');
      for (const lz of [10.1, 11.5, 12.9]) {
        add(-0.501, 0, 0.009, 0.23, lz, 0.65, STEEL_MID, 'trim');
      }
      add(-0.493, 0, 0.007, 0.36, 14.9, 0.7, STEEL_DARK, 'trim');
      add(-0.494, 0, 0.008, 0.20, 6.4, 2.1, STEEL_DARK, 'trim');
      add(-0.501, 0, 0.006, 0.165, 6.75, 1.4, '#E2E8F0', 'trim');
      for (const sy of [-1, 1]) {
        add(-0.495, sy * 0.175, 0.011, 0.078, 7.5, 4.6, STEEL_DARK, 'trim');
        add(
          -0.505,
          sy * 0.175,
          v.braking ? 0.018 : 0.011,
          0.052,
          8.0,
          3.6,
          v.braking ? '#EF4444' : '#991B1B',
          'brake',
        );
      }
      if (speedster) {
        // Sleek Speedster chassis: racing lower side stripes, front aero splitter, rear spoiler bar,
        // plus dual chrome exhaust ports & lower aero diffuser visible up-close in Chase Cam.
        for (const sy of [-1, 1]) add(-0.02, sy * (wid / 2 + 0.008), 0.56, 0.014, 5.2, 1.1, '#F8FAFC', 'trim');
        add(0.30, 0, 0.06, wid + 0.03, 3.0, 1.0, '#0F172A', 'trim');
        for (const sy of [-1, 1]) add(-0.44, sy * 0.16, 0.04, 0.03, 16.0, 4.2, STEEL_DARK, 'trim');
        add(-0.47, 0, 0.09, wid + 0.08, 20.2, 1.1, liveryHex, 'trim');
        for (const sy of [-1, 1]) {
          add(-0.504, sy * 0.15, 0.036, 0.068, 2.7, 1.3, '#CBD5E1', 'trim');
          add(-0.524, sy * 0.15, 0.010, 0.044, 2.95, 0.8, '#0F172A', 'trim');
          add(-0.498, sy * 0.175, 0.012, 0.06, 13.0, 1.4, '#F8FAFC', 'trim');
        }
        add(-0.498, 0, 0.018, 0.19, 2.8, 1.1, '#0F172A', 'trim');
      }
      // Operator seat (cushion + back) & steering console
      add(-0.12, 0, 0.18, 0.22, 10, 2.2, '#0F172A', 'seat');
      add(-0.21, 0, 0.05, 0.2, 10, 5, '#0F172A', 'seat');
      add(0.08, 0, 0.08, 0.14, 10, 4, STEEL, 'console');
      // 3-box stylized seated operator (hi-vis vest torso, head, cosmetic hard hat)
      add(-0.12, opLeanY * 0.6 + opHeadSideY * 0.35, 0.13, 0.18, 12.2, 5.4, '#84CC16', 'operator');
      add(-0.11 + opHeadBackX, opLeanY + opHeadSideY, 0.10, 0.10, 17.6, 2.8, '#E5B887', 'operator', opHeadYaw);
      add(-0.105 + opHeadBackX, opLeanY + opHeadSideY, 0.135, 0.13, 20.4, 2.1, hatHex, 'operator', opHeadYaw);
      for (const sx of [-0.22, 0.08]) for (const sy of [-1, 1]) add(sx, sy * 0.19, 0.04, 0.04, 10, 14, STEEL, 'guardPost');
      add(-0.07, 0, 0.4, 0.42, 24, 2, STEEL_MID, 'guardRoof'); // overhead guard
      for (const sy of [-1, 1]) add(0.27, sy * 0.17, 0.02, 0.06, 8.6, 1.2, '#FEF9C3', 'light'); // headlights
    }
    mast(0.4, wid, reach ? MAST_COLLAPSED_REACH : MAST_COLLAPSED_COUNTERBALANCE);
    cargoAt(0.62, forkZ + 2);
  }
  const blink = Math.floor(nowMs / 350) % 2 === 0 && (Math.abs(v.speedNow ?? 0) > 0.2 || v.state === 'picking');
  add(
    model === 'agv' ? -0.3 : -0.22,
    0,
    0.08,
    0.08,
    model === 'agv' ? 9.5 : model === 'reach' ? 25.6 : 26,
    3,
    blink ? beaconOnHex : beaconOffHex,
    'beacon',
  );
  if (model === 'agv' && v.braking) {
    for (const sy of [-1, 1]) add(-0.45, sy * 0.15, 0.04, 0.08, 6, 3, '#EF4444', 'brake');
  }
  // Braking / acceleration pitch: rotate everything sprung (not the tyres, which stay on the floor)
  // about the front axle line. Iso can't tilt boxes, so it gets the rotation's displacement: front
  // parts dip, and tall parts (mast, carriage, load) sway forward in proportion to their height.
  const pitch = opts.motion?.pitch ?? 0;
  if (Math.abs(pitch) > 1e-4) {
    const sp = Math.sin(pitch);
    const cp = Math.cos(pitch);
    for (const q of parts) {
      if (q.role === 'wheel' || q.role === 'hub' || q.role === 'lug') continue;
      const lx = (q.cx - p.x) * ca + (q.cy - p.y) * sa; // tiles ahead of the vehicle centre
      const zMid = (q.z0 + q.h / 2) / PX_PER_TILE; // part centre height in tiles
      const nx = lx * cp + zMid * sp; // rotate (lx, z) about the origin by -pitch
      const nz = -lx * sp + zMid * cp;
      q.cx += ca * (nx - lx);
      q.cy += sa * (nx - lx);
      q.z0 = Math.max(0, q.z0 + (nz - zMid) * PX_PER_TILE);
      q.pitch = pitch;
    }
  }
  // Cornering lateral body roll: rotate sprung parts around the longitudinal axis (tyres stay planted).
  const roll = opts.motion?.roll ?? 0;
  if (Math.abs(roll) > 1e-4) {
    const sr = Math.sin(roll);
    const cr = Math.cos(roll);
    for (const q of parts) {
      if (q.role === 'wheel' || q.role === 'hub' || q.role === 'lug') continue;
      const ly = -(q.cx - p.x) * sa + (q.cy - p.y) * ca; // tiles laterally along vehicle +y normal
      const zMid = (q.z0 + q.h / 2) / PX_PER_TILE; // part centre height in tiles
      const ny = ly * cr + zMid * sr; // rotate (ly, z) around longitudinal axis by roll
      const nz = -ly * sr + zMid * cr;
      q.cx += -sa * (ny - ly);
      q.cy += ca * (ny - ly);
      q.z0 = Math.max(0, q.z0 + (nz - zMid) * PX_PER_TILE);
      q.roll = roll;
    }
  }
  // Damped vertical suspension dip / rebound on sprung parts (tyres stay on the floor).
  const suspensionZ = opts.motion?.suspensionZ ?? 0;
  if (Math.abs(suspensionZ) > 1e-4) {
    for (const q of parts) {
      if (q.role === 'wheel' || q.role === 'hub' || q.role === 'lug') continue;
      q.z0 = Math.max(0, q.z0 + suspensionZ);
    }
  }
  parts.sort((a, b) => isoDepth(a.cx, a.cy, camRot) - isoDepth(b.cx, b.cy, camRot) || a.z0 - b.z0);
  return parts;
}


export const CHARGE_RATE_PER_MIN = 5;
export const CHARGE_CUE_PERIOD_MS = 1200;

export interface ChargeCueFrame {
  active: boolean;
  label: string;
  zOffset: number;
  alpha: number;
  ringRadius: number;
  ringZ: number;
}

/** True when an AI or human-driven vehicle is actively charging on a charger pad. */
export function isVehicleCharging(
  v: Pick<Vehicle, 'state' | 'humanCharging' | 'battery'>,
): boolean {
  return v.state === 'charging' || Boolean(v.humanCharging);
}

/**
 * Computes the floating "+5" charge visual cue animation state (rising label offset,
 * fade alpha, and ascending isometric energy ring) for a vehicle at `nowMs`.
 */
export function computeChargeVisualCue(
  v: Pick<Vehicle, 'state' | 'humanCharging' | 'battery'>,
  nowMs: number,
  reducedMotion = false,
): ChargeCueFrame {
  if (!isVehicleCharging(v)) {
    return { active: false, label: '', zOffset: 0, alpha: 0, ringRadius: 0, ringZ: 0 };
  }
  const label = `⚡ +${CHARGE_RATE_PER_MIN}`;
  if (reducedMotion) {
    return {
      active: true,
      label,
      zOffset: 10,
      alpha: 0.95,
      ringRadius: 0.64,
      ringZ: 14,
    };
  }
  const phase =
    (((nowMs % CHARGE_CUE_PERIOD_MS) + CHARGE_CUE_PERIOD_MS) % CHARGE_CUE_PERIOD_MS) /
    CHARGE_CUE_PERIOD_MS;
  const zOffset = phase * 22;
  // Fades fully out at the wrap (the old 0.15 floor left the label visible as it jumped back down).
  const alpha = Math.sin(phase * Math.PI);
  const ringZ = 4 + phase * 26;
  const ringRadius = 0.56 + 0.14 * Math.sin(phase * Math.PI);
  return { active: true, label, zOffset, alpha, ringRadius, ringZ };
}

export interface VehicleDrawState {
  worldT: number;
  dim: boolean;
  emphasised: boolean;
  brainError: boolean;
  pulse: (periodMs: number, phase?: number) => number; // 0..1 (constant when reduced motion)
  nowMs: number;
  reducedMotion?: boolean;
  siteId?: string;
  /** Wheel roll / steer from the renderer's `WheelOdometer` (wheels sit still without it). */
  motion?: WheelMotion;
  /** Optional per-tier stack lean (Floor Trials): bends the carried stack and stretches its shadow. */
  lean?: CargoLean;
}

/** Body footprint (tiles) for the ground shadow, centred `ox` ahead of the vehicle origin. */
export function footprintOf(model: ModelKind): { len: number; wid: number; ox: number } {
  if (model === 'agv') return { len: 0.94, wid: 0.58, ox: 0 };
  if (model === 'reach') return { len: 0.98, wid: 0.5, ox: 0.0 };
  return { len: 1.0, wid: 0.6, ox: -0.04 };
}

export function drawVehicle(
  pt: Painter,
  v: Vehicle,
  p: Pose,
  s: VehicleDrawState,
  siteId = s.siteId ?? 'den-1',
): void {
  const ctx = pt.ctx;
  const team = teamColor(v);
  ctx.save();
  ctx.globalAlpha = s.dim ? 0.4 : 1;
  const model = modelOf(v.type, v.chassis);
  if (typeof (pt as Partial<Painter>).footprintShadow === 'function') {
    const fp = footprintOf(model);
    pt.footprintShadow(p.x + Math.cos(p.a) * fp.ox, p.y + Math.sin(p.a) * fp.ox, fp.len, fp.wid, p.a, 0.32);
  } else {
    pt.poly(pt.circleGrid(p.x, p.y, 0.62), 'rgba(15,23,42,0.16)'); // contact shadow
  }
  pt.poly(pt.circleGrid(p.x, p.y, 0.72), null, team, s.emphasised ? 3 : 1.5); // team ring
  const speed = v.speedNow ?? 0;
  const stunned = s.worldT < (v.stunnedUntil ?? 0);
  const boosting =
    (Boolean(v.input?.boost) || (v.human && Math.abs(speed) > BOOST_COLLISION_SPEED)) && !stunned;
  if (boosting) {
    const hasCargo = (v.cargo?.length ?? 0) > 0;
    pt.poly(
      pt.circleGrid(p.x, p.y, 0.84),
      hasCargo ? 'rgba(239,68,68,0.18)' : 'rgba(245,158,11,0.18)',
      hasCargo ? '#EF4444' : '#F59E0B',
      2.2,
    );
  }
  if (Math.abs(speed) > 0.3 && !stunned) {
    const ca = Math.cos(p.a);
    const sa = Math.sin(p.a);
    const dir = Math.sign(speed);
    const n = -sa;
    const m = ca;
    pt.poly(
      [
        pt.P(p.x + ca * 0.5 * dir + n * 0.18, p.y + sa * 0.5 * dir + m * 0.18),
        pt.P(p.x + ca * 2.0 * dir + n * 0.55, p.y + sa * 2.0 * dir + m * 0.55),
        pt.P(p.x + ca * 2.0 * dir - n * 0.55, p.y + sa * 2.0 * dir - m * 0.55),
        pt.P(p.x + ca * 0.5 * dir - n * 0.18, p.y + sa * 0.5 * dir - m * 0.18),
      ],
      'rgba(253,230,138,0.22)',
    ); // headlight pool
  }
  const cue = computeChargeVisualCue(v, s.nowMs, Boolean(s.reducedMotion));
  if (cue.active) {
    const k = s.pulse(1257) * 2 - 1; // sin(now/200)
    pt.poly(pt.circleGrid(p.x, p.y, 0.8 + 0.08 * k), 'rgba(34,197,94,0.22)', '#16A34A', 2);
  }

  const cargo = v.cargo ?? [];
  const camRot = pt.cam?.rot ?? 0;
  if (s.lean && cargo.length > 0) drawLeanShadow(pt, v, p, s.lean, cargo.length);
  const canWheel = typeof (pt as Partial<Painter>).wheel === 'function';
  // LOD: rims are a couple of pixels when zoomed out; skip them there.
  const lowDetail = (pt.cam?.zoom ?? 1) < 0.9;
  for (const q of vehicleParts(v, p, s.nowMs, siteId, true, camRot, { motion: s.motion, lean: s.lean })) {
    if (lowDetail && q.role === 'hub') continue;
    const a = p.a + (q.yaw ?? 0);
    const hasAlpha = q.alpha !== undefined && q.alpha < 1;
    const prevAlpha = ctx.globalAlpha;
    if (hasAlpha) ctx.globalAlpha = prevAlpha * q.alpha!;
    if (q.shape === 'wheel' && canWheel) pt.wheel(q.cx, q.cy, q.len, q.wid, a, q.z0, q.h, q.hex, 'rgba(15,23,42,0.35)');
    else if (q.shape === 'cyl' && typeof (pt as Partial<Painter>).cyl === 'function') pt.cyl(q.cx, q.cy, q.len / 2, q.z0, q.h, q.hex);
    else pt.oBox(q.cx, q.cy, q.len, q.wid, a, q.z0, q.h, q.hex, 'rgba(15,23,42,0.28)');
    if (hasAlpha) ctx.globalAlpha = prevAlpha;
  }

  if (cue.active) {
    const ringPts: [number, number][] = [];
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      ringPts.push(pt.P(p.x + Math.cos(a) * cue.ringRadius, p.y + Math.sin(a) * cue.ringRadius, cue.ringZ));
    }
    ctx.save();
    ctx.globalAlpha = (s.dim ? 0.4 : 1) * cue.alpha;
    pt.poly(ringPts, null, '#22C55E', 1.8);
    ctx.restore();
  }
  if (stunned) {
    ctx.setLineDash([5, 4]);
    pt.poly(pt.circleGrid(p.x, p.y, 0.85), null, '#DC2626', 2.5);
    ctx.setLineDash([]);
  }
  if (s.brainError) pt.poly(pt.circleGrid(p.x, p.y, 0.95), null, '#E11D48', 2.5);
  ctx.restore();
}

/** Fork-tip offset (tiles ahead of the vehicle centre) where carried cargo sits. */
export function cargoOffset(type: string | undefined): number {
  return modelOf(type) === 'agv' ? -0.02 : 0.62;
}

/**
 * Floor shadow under a carried stack, stretched and shifted toward the lean so the tilt reads from
 * above (the iso view hides lateral offsets of tall stacks otherwise).
 */
function drawLeanShadow(pt: Painter, v: Vehicle, p: Pose, lean: CargoLean, n: number): void {
  const ca = Math.cos(p.a);
  const sa = Math.sin(p.a);
  const ox = cargoOffset(v.type);
  const top = lean.tiers[n] ?? 0;
  const shift = top * 0.8;
  const cx = p.x + ca * ox - sa * shift;
  const cy = p.y + sa * ox + ca * shift;
  const rf = 0.3;
  const rl = 0.3 + Math.abs(top) * 0.9;
  const pts: [number, number][] = [];
  for (let k = 0; k < 20; k++) {
    const t = (k / 20) * Math.PI * 2;
    const f = Math.cos(t) * rf;
    const l = Math.sin(t) * rl;
    pts.push(pt.P(cx + ca * f - sa * l, cy + sa * f + ca * l));
  }
  const alpha = 0.14 + Math.min(0.12, Math.abs(top) * 0.25) + lean.warn * 0.06;
  pt.poly(pts, `rgba(15,23,42,${alpha.toFixed(3)})`);
}
