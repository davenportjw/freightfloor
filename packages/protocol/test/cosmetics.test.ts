import { describe, expect, it } from 'vitest';
import {
  ActiveCrisisSchema,
  CARGO_TRAITS,
  CargoTraitSchema,
  ClientMessageSchema,
  COSMETIC_CATALOG,
  COSMETIC_SLOTS,
  CosmeticCatalogItemSchema,
  CosmeticLoadoutSchema,
  CosmeticSlotSchema,
  DEFAULT_COSMETIC_LOADOUT,
  DeltaMessageSchema,
  evaluateUnlockedCosmetics,
  FLOOR_CRISIS_KINDS,
  FloorCrisisKindSchema,
  FORKLIFT_CLASSES,
  ForkliftClassSchema,
  getCosmeticItem,
  HonkMessageSchema,
  OrderDeltaSchema,
  ProfileCosmeticsResponseSchema,
  QuantisedVehicleDeltaSchema,
  sanitizeCosmeticLoadout,
  SetChassisMessageSchema,
  SetCosmeticsMessageSchema,
  WelcomeMessageSchema,
  type ActiveCrisis,
  type CosmeticSlot,
} from '../src/index.js';

describe('@warehouse/protocol Wave 1 Stage 0: Gameplay & Cosmetics Contracts', () => {
  describe('ForkliftClass, CargoTrait, FloorCrisisKind & ActiveCrisis', () => {
    it('validates ForkliftClassSchema enum members and rejects unknown classes', () => {
      expect(FORKLIFT_CLASSES).toEqual(['counterbalance', 'reach', 'speedster']);
      for (const cls of FORKLIFT_CLASSES) {
        expect(ForkliftClassSchema.parse(cls)).toBe(cls);
      }
      expect(ForkliftClassSchema.safeParse('tug').success).toBe(false);
    });

    it('validates CargoTraitSchema enum members and rejects unknown traits', () => {
      expect(CARGO_TRAITS).toEqual(['standard', 'fragile', 'heavy', 'perishable', 'hazmat']);
      for (const trait of CARGO_TRAITS) {
        expect(CargoTraitSchema.parse(trait)).toBe(trait);
      }
      expect(CargoTraitSchema.safeParse('explosive').success).toBe(false);
    });

    it('validates FloorCrisisKindSchema and ActiveCrisisSchema', () => {
      expect(FLOOR_CRISIS_KINDS).toEqual([
        'express_convoy',
        'brownout',
        'xdock_surge',
        'hazmat_leak',
      ]);
      for (const kind of FLOOR_CRISIS_KINDS) {
        expect(FloorCrisisKindSchema.parse(kind)).toBe(kind);
      }
      expect(FloorCrisisKindSchema.safeParse('blizzard').success).toBe(false);

      const crisis: ActiveCrisis = {
        kind: 'express_convoy',
        label: 'Express Convoy — Bays E1 & E2',
        startedAt: 120,
        endsAt: 165,
        targetBays: ['E1', 'E2'],
        multiplier: 1.75,
      };
      expect(ActiveCrisisSchema.parse(crisis)).toEqual(crisis);
      expect(ActiveCrisisSchema.safeParse({ ...crisis, multiplier: 0 }).success).toBe(false);
      expect(ActiveCrisisSchema.safeParse({ ...crisis, multiplier: -1 }).success).toBe(false);
    });
  });

  describe('Cosmetics catalog, milestone evaluation & loadout sanitization', () => {
    it('provides valid catalog entries (4-5 per slot) with unique ids and default starters', () => {
      expect(COSMETIC_SLOTS).toEqual(['livery', 'hat', 'beacon', 'horn']);
      for (const slot of COSMETIC_SLOTS) {
        expect(CosmeticSlotSchema.parse(slot)).toBe(slot);
      }
      expect(CosmeticLoadoutSchema.parse(DEFAULT_COSMETIC_LOADOUT)).toEqual({
        livery: 'standard',
        hat: 'standard',
        beacon: 'amber',
        horn: 'beep',
      });

      const bySlot: Record<CosmeticSlot, Set<string>> = {
        livery: new Set(),
        hat: new Set(),
        beacon: new Set(),
        horn: new Set(),
      };

      for (const item of COSMETIC_CATALOG) {
        expect(CosmeticCatalogItemSchema.parse(item)).toEqual(item);
        expect(bySlot[item.slot].has(item.id)).toBe(false);
        bySlot[item.slot].add(item.id);
      }

      for (const slot of COSMETIC_SLOTS) {
        expect(bySlot[slot].size).toBeGreaterThanOrEqual(4);
        expect(bySlot[slot].size).toBeLessThanOrEqual(5);
        const starter = getCosmeticItem(slot, DEFAULT_COSMETIC_LOADOUT[slot]);
        expect(starter).toBeDefined();
        expect(starter!.milestone.target).toBe(0);
      }
    });

    it('evaluateUnlockedCosmetics unlocks defaults at zero stats and awards milestones accurately', () => {
      const starter = evaluateUnlockedCosmetics({});
      expect(starter).toEqual({
        livery: ['standard'],
        hat: ['standard'],
        beacon: ['amber'],
        horn: ['beep'],
      });

      const mid = evaluateUnlockedCosmetics({
        totalDeliveries: 25,
        perfectLifts: 5,
        shiftsPlayed: 3,
        nearMisses: Number.NaN,
      });
      expect(mid.livery).toEqual(['standard', 'alpine_chrome']);
      expect(mid.hat).toEqual(['standard', 'hi_vis', 'cobalt']);
      expect(mid.beacon).toEqual(['amber', 'emerald']);
      expect(mid.horn).toEqual(['beep', 'cleanroom_chime']);

      const maxed = evaluateUnlockedCosmetics({
        totalDeliveries: 100,
        bestBlitzPts: 2000,
        bestStreak: 20,
        shiftsPlayed: 10,
        perfectLifts: 20,
        nearMisses: 25,
        crossDocks: 15,
        crisesCompleted: 10,
        cleanShifts: 10,
        trialStars: 30,
      });
      for (const slot of COSMETIC_SLOTS) {
        const expected = COSMETIC_CATALOG.filter((c) => c.slot === slot).map((c) => c.id);
        expect(maxed[slot]).toEqual(expected);
      }
    });

    it('sanitizeCosmeticLoadout enforces unlocked catalog ids and falls back to defaults', () => {
      const unlocked = evaluateUnlockedCosmetics({
        totalDeliveries: 25,
        bestStreak: 10,
      });

      expect(
        sanitizeCosmeticLoadout(
          {
            livery: 'alpine_chrome',
            hat: 'gold_foreman',
            beacon: 'crimson_strobe', // locked
            horn: 'unknown_horn', // unknown
          },
          unlocked,
        ),
      ).toEqual({
        livery: 'alpine_chrome',
        hat: 'gold_foreman',
        beacon: 'amber',
        horn: 'beep',
      });

      // Cross-slot spoofing (e.g. putting a livery id in the hat slot) is rejected.
      expect(
        sanitizeCosmeticLoadout(
          {
            livery: 'alpine_chrome',
            hat: 'alpine_chrome',
            beacon: 'standard',
            horn: 'amber',
          },
          {
            livery: ['standard', 'alpine_chrome'],
            hat: ['standard', 'alpine_chrome'],
            beacon: ['amber', 'standard'],
            horn: ['beep', 'amber'],
          },
        ),
      ).toEqual({
        livery: 'alpine_chrome',
        hat: 'standard',
        beacon: 'amber',
        horn: 'beep',
      });

      expect(sanitizeCosmeticLoadout(null, unlocked)).toEqual(DEFAULT_COSMETIC_LOADOUT);
      expect(sanitizeCosmeticLoadout(undefined, unlocked)).toEqual(DEFAULT_COSMETIC_LOADOUT);
    });

    it('validates ProfileCosmeticsResponseSchema', () => {
      const stats = { totalDeliveries: 30, bestBlitzPts: 1250 };
      const unlocked = evaluateUnlockedCosmetics(stats);
      const payload = {
        unlocked,
        equipped: sanitizeCosmeticLoadout(
          { livery: 'hazard_gold', hat: 'hi_vis', beacon: 'amber', horn: 'cleanroom_chime' },
          unlocked,
        ),
        stats,
        catalog: [...COSMETIC_CATALOG],
      };
      expect(ProfileCosmeticsResponseSchema.parse(payload)).toEqual(payload);
      expect(
        ProfileCosmeticsResponseSchema.safeParse({
          ...payload,
          stats: { totalDeliveries: -1 },
        }).success,
      ).toBe(false);
    });
  });

  describe('Wave 1 WS Client & Server Delta Extensions', () => {
    it('validates SetChassis, SetCosmetics, and Honk client messages', () => {
      const chassisMsg = { type: 'setChassis' as const, chassis: 'reach' as const };
      expect(SetChassisMessageSchema.parse(chassisMsg)).toEqual(chassisMsg);
      expect(ClientMessageSchema.parse(chassisMsg)).toEqual(chassisMsg);
      expect(SetChassisMessageSchema.safeParse({ type: 'setChassis', chassis: 'tank' }).success).toBe(
        false,
      );

      const cosmeticsMsg = {
        type: 'setCosmetics' as const,
        cosmetics: DEFAULT_COSMETIC_LOADOUT,
      };
      expect(SetCosmeticsMessageSchema.parse(cosmeticsMsg)).toEqual(cosmeticsMsg);
      expect(ClientMessageSchema.parse(cosmeticsMsg)).toEqual(cosmeticsMsg);

      const honkMsg = { type: 'honk' as const };
      expect(HonkMessageSchema.parse(honkMsg)).toEqual(honkMsg);
      expect(ClientMessageSchema.parse(honkMsg)).toEqual(honkMsg);
    });

    it('validates extended QuantisedVehicleDeltaSchema, OrderDeltaSchema, DeltaMessageSchema, and WelcomeMessageSchema', () => {
      const vehicle = {
        id: 'FL-07',
        chassis: 'speedster' as const,
        cosmetics: DEFAULT_COSMETIC_LOADOUT,
        sway: -0.35,
        swayWarn: 0.65,
        nearMissStreak: 3,
        buzzerGraceUntil: 245.5,
        honkAt: 180.2,
      };
      expect(QuantisedVehicleDeltaSchema.parse(vehicle)).toEqual(vehicle);
      expect(QuantisedVehicleDeltaSchema.parse({ id: 'FL-07', buzzerGraceUntil: null }).buzzerGraceUntil).toBeNull();
      expect(QuantisedVehicleDeltaSchema.safeParse({ id: 'FL-07', swayWarn: 1.1 }).success).toBe(false);
      expect(QuantisedVehicleDeltaSchema.safeParse({ id: 'FL-07', swayWarn: -0.1 }).success).toBe(false);
      expect(QuantisedVehicleDeltaSchema.safeParse({ id: 'FL-07', nearMissStreak: -1 }).success).toBe(false);
      expect(QuantisedVehicleDeltaSchema.safeParse({ id: 'FL-07', nearMissStreak: 1.5 }).success).toBe(false);

      const order = {
        id: 501,
        bay: 'E3',
        state: 'open' as const,
        trait: 'perishable' as const,
        freshness: 0.82,
        sku: 'SKU-COLD-01',
      };
      expect(OrderDeltaSchema.parse(order)).toEqual(order);
      expect(OrderDeltaSchema.safeParse({ id: 501, freshness: 1.2 }).success).toBe(false);
      expect(OrderDeltaSchema.safeParse({ id: 501, trait: 'radioactive' }).success).toBe(false);

      const crisis: ActiveCrisis = {
        kind: 'brownout',
        label: 'Grid Brownout',
        startedAt: 90,
        endsAt: 135,
        targetBays: ['E4'],
        multiplier: 1.5,
      };
      const delta = {
        type: 'delta' as const,
        t: 100,
        vehicles: [vehicle],
        orders: [order],
        events: [],
        activeCrisis: crisis,
      };
      expect(DeltaMessageSchema.parse(delta)).toEqual(delta);
      expect(DeltaMessageSchema.parse({ ...delta, activeCrisis: null }).activeCrisis).toBeNull();
      expect(
        DeltaMessageSchema.safeParse({
          ...delta,
          orders: [{ id: 501, freshness: -0.2 }],
        }).success,
      ).toBe(false);

      const welcome = {
        type: 'welcome' as const,
        you: {
          clientId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
          name: 'Driver',
          vid: 'FL-07',
          siteId: 'den-1' as const,
        },
        snapshot: { v: 5, activeCrisis: crisis },
      };
      expect(WelcomeMessageSchema.parse(welcome).snapshot.activeCrisis).toEqual(crisis);
      expect(
        WelcomeMessageSchema.safeParse({
          ...welcome,
          snapshot: { v: 5, activeCrisis: { ...crisis, multiplier: 0 } },
        }).success,
      ).toBe(false);
    });
  });
});
