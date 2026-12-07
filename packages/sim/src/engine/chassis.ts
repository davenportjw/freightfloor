import { FORKLIFT_CLASSES, isTimedRun, type ForkliftClass } from '@warehouse/protocol';
import type { Vehicle, VehicleType, World } from '../types.js';
import { emit } from './rng.js';

/** Playable forklift class physics & perk specification. */
export interface ChassisSpec {
  id: ForkliftClass;
  label: string;
  tagline: string;
  /** Cruise & top-speed multiplier. */
  speedMul: number;
  /** Boost multiplier scaling (1.0 = full boost, 0.9 = controlled boost). */
  boostMul: number;
  /** Steering turn-rate multiplier. */
  turnMul: number;
  /** Default pallet stack capacity on forks. */
  stackCap: number;
  /** Pallet stack capacity when Heavy Fork / batch perk is unlocked. */
  upgradedStackCap: number;
  /** Rack-lift minigame window width multiplier. */
  liftWinMul: number;
  /** Charger refill speed multiplier. */
  chargeMul: number;
  /** Wider glancing wall-scrape forgiveness & softer speed scrub. */
  scrapeShield: boolean;
  /** Stronger narrow-aisle corridor alignment & centering assist. */
  narrowAisleAssist: boolean;
  /** Aligned vehicle chassis render/wire type. */
  vehicleType: VehicleType;
}

export const CHASSIS_SPECS: Record<ForkliftClass, ChassisSpec> = {
  counterbalance: {
    id: 'counterbalance',
    label: 'Counterbalance',
    tagline: 'Balanced workhorse with scrape bumper & 3-stack perk ceiling.',
    speedMul: 1.0,
    boostMul: 1.0,
    turnMul: 1.0,
    stackCap: 2,
    upgradedStackCap: 3,
    liftWinMul: 1.0,
    chargeMul: 1.0,
    scrapeShield: true,
    narrowAisleAssist: false,
    vehicleType: 'counterbalance',
  },
  reach: {
    id: 'reach',
    label: 'Reach Truck',
    tagline: 'Tight-turn precision with wide rack-lift windows & narrow-aisle assist.',
    speedMul: 0.96,
    boostMul: 0.9,
    turnMul: 1.22,
    stackCap: 2,
    upgradedStackCap: 2,
    liftWinMul: 1.35,
    chargeMul: 1.0,
    scrapeShield: false,
    narrowAisleAssist: true,
    vehicleType: 'reach',
  },
  speedster: {
    id: 'speedster',
    label: 'Speedster',
    tagline: 'Solo sprint chassis with +15% speed & fast charging.',
    speedMul: 1.15,
    boostMul: 1.0,
    turnMul: 1.08,
    stackCap: 1,
    upgradedStackCap: 1,
    liftWinMul: 0.95,
    chargeMul: 1.3,
    scrapeShield: false,
    narrowAisleAssist: false,
    vehicleType: 'turret',
  },
};

export function isForkliftClass(value: unknown): value is ForkliftClass {
  return typeof value === 'string' && (FORKLIFT_CLASSES as readonly string[]).includes(value);
}

/** Resolve the active ChassisSpec for a vehicle or class id (defaults to `counterbalance`). */
export function chassisSpecOf(v?: Pick<Vehicle, 'chassis'> | ForkliftClass | null): ChassisSpec {
  const key = typeof v === 'string' ? v : v?.chassis;
  if (key && key in CHASSIS_SPECS) return CHASSIS_SPECS[key as ForkliftClass];
  return CHASSIS_SPECS.counterbalance;
}

/**
 * Switch a driver's forklift class. Allowed in Free Range or before a timed Blitz/Daily
 * clock starts. Locked once a timed run starts or finishes. Returns null on success, or a reason string.
 */
export function setDriverChassis(
  w: World,
  vOrId: Vehicle | string,
  chassis: ForkliftClass,
): string | null {
  if (!isForkliftClass(chassis)) return `Unknown forklift class: ${String(chassis)}.`;
  const v =
    typeof vOrId === 'string'
      ? w.vehicles.find(
          (x) =>
            x.id === vOrId ||
            x.controlledByClientId === vOrId ||
            x.ownerClientId === vOrId ||
            x.driver === vOrId,
        )
      : vOrId;
  if (!v) return 'Unknown vehicle.';
  if (v.human && isTimedRun(v.runMode) && (v.runStartedAt !== null || Boolean(v.runFinished))) {
    return 'Cannot switch forklift class after a timed run has started or finished.';
  }
  const spec = CHASSIS_SPECS[chassis];
  if (v.cargo.length > spec.stackCap) {
    return `Drop cargo before switching to ${spec.label} (max ${spec.stackCap} pallet${spec.stackCap === 1 ? '' : 's'}).`;
  }
  v.chassis = chassis;
  v.type = spec.vehicleType;
  emit(w, 'chassis', `${v.driver || v.id} selected ${spec.label} chassis.`, {
    vid: v.id,
    chassis,
  });
  return null;
}
