import { describe, expect, it } from 'vitest';
import {
  ALL_TRIAL_LEVELS,
  CUSTOM_TRIAL_MAX_CONES,
  CUSTOM_TRIAL_MAX_PALLETS,
  CUSTOM_TRIAL_MAX_TRAFFIC,
  TRIAL_SHARE_CODE_MAX_CHARS,
  TRIAL_SHARE_CODE_PREFIX,
  createTrial,
  decodeTrialShareCode,
  encodeTrialShareCode,
  trialLevel,
  validateCustomTrialLevel,
  type TrialLevel,
} from '../src/index.js';

function rawEncode(obj: unknown): string {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${TRIAL_SHARE_CODE_PREFIX}${b64}`;
}

describe('Floor Trials share codes', () => {
  it('round-trips every built-in level across all 4 regional sites and stays playable', () => {
    for (const src of ALL_TRIAL_LEVELS) {
      const code = encodeTrialShareCode(src);
      expect(code.startsWith(TRIAL_SHARE_CODE_PREFIX), src.id).toBe(true);
      expect(code.length, src.id).toBeLessThan(TRIAL_SHARE_CODE_MAX_CHARS);

      const decoded = decodeTrialShareCode(code);
      expect(decoded.ok, `${src.id}: ${decoded.ok ? '' : decoded.error}`).toBe(true);
      if (!decoded.ok) continue;
      expect(decoded.level.packId).toBe('custom');
      expect(decoded.level.siteId).toBe(src.siteId ?? 'den-1');
      expect(decoded.level.name).toBe(src.name);
      expect(decoded.level.pallets).toEqual(src.pallets);
      expect(decoded.level.stackMax).toBe(src.stackMax);
      expect(decoded.level.id).toMatch(/^custom-[0-9a-f]{8}$/);

      const tr = createTrial(decoded.level);
      expect(tr.world.siteId).toBe(src.siteId ?? 'den-1');
      expect(tr.state.par).toBeGreaterThan(5);
    }
  });

  it('produces deterministic IDs and encodes cleanly for custom regional levels', () => {
    const custom: TrialLevel = {
      id: 'ignored',
      num: 9,
      siteId: 'phx-3',
      packId: 'custom',
      name: 'Cleanroom Sprint',
      blurb: 'Fast wafer run past Gowning.',
      tip: 'Keep corners gentle.',
      start: { x: 20, y: 3, angle: 0 },
      pallets: [
        { rack: 'D2-2', bay: 'E1', fragile: true },
        { rack: 'E1-4', bay: 'E1' },
      ],
      stackMax: 2,
      cones: [{ x: 25, y: 3 }],
    };
    const code1 = encodeTrialShareCode(custom);
    const code2 = encodeTrialShareCode(custom);
    expect(code1).toBe(code2);

    const dec = decodeTrialShareCode(`  ${code1}\n`);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.level.siteId).toBe('phx-3');
      expect(dec.level.name).toBe('Cleanroom Sprint');
      expect(dec.level.cones).toEqual([{ x: 25, y: 3 }]);
    }
  });

  it('rejects malformed prefixes, bad base64, corrupt JSON, wrong version, and oversized codes', () => {
    expect(decodeTrialShareCode('')).toMatchObject({ ok: false });
    expect(decodeTrialShareCode('wrong_abc')).toMatchObject({ ok: false });
    expect(decodeTrialShareCode(`${TRIAL_SHARE_CODE_PREFIX}!!!not-b64!!!`)).toMatchObject({ ok: false });
    expect(decodeTrialShareCode(`${TRIAL_SHARE_CODE_PREFIX}${Buffer.from('{bad', 'utf8').toString('base64url')}`)).toMatchObject({
      ok: false,
    });
    expect(decodeTrialShareCode(`${TRIAL_SHARE_CODE_PREFIX}${'a'.repeat(TRIAL_SHARE_CODE_MAX_CHARS)}`)).toMatchObject({
      ok: false,
    });
    expect(decodeTrialShareCode(rawEncode({ v: 2, siteId: 'den-1' }))).toMatchObject({ ok: false });
  });

  it('strictly rejects blocked start, out-of-bounds coords, invalid site racks/bays, and excess limits', () => {
    const base = {
      v: 1,
      siteId: 'slc-2',
      name: 'Test',
      start: { x: 35, y: 11, angle: 0 },
      stackMax: 2,
      pallets: [{ rack: 'F1-2', bay: 'E1' }],
    };

    // Out of bounds start
    expect(decodeTrialShareCode(rawEncode({ ...base, start: { x: 0, y: 11, angle: 0 } }))).toMatchObject({ ok: false });
    // Start inside Seed Vault structure on slc-2 (16..19, 14..18)
    expect(decodeTrialShareCode(rawEncode({ ...base, start: { x: 17, y: 15, angle: 0 } }))).toMatchObject({ ok: false });
    // Unknown rack on slc-2 (O exists in Band 2 on slc-2, try bogus rack Z9-9)
    expect(decodeTrialShareCode(rawEncode({ ...base, pallets: [{ rack: 'Z9-9', bay: 'E1' }] }))).toMatchObject({ ok: false });
    // Unknown bay
    expect(decodeTrialShareCode(rawEncode({ ...base, pallets: [{ rack: 'F1-2', bay: 'E99' }] }))).toMatchObject({ ok: false });
    // Invalid siteId
    expect(decodeTrialShareCode(rawEncode({ ...base, siteId: 'nyc-9' }))).toMatchObject({ ok: false });
    // Too many pallets
    const tooManyPallets = Array.from({ length: CUSTOM_TRIAL_MAX_PALLETS + 1 }, () => ({ rack: 'F1-2', bay: 'E1' }));
    expect(decodeTrialShareCode(rawEncode({ ...base, pallets: tooManyPallets }))).toMatchObject({ ok: false });
    // Too many cones
    const tooManyCones = Array.from({ length: CUSTOM_TRIAL_MAX_CONES + 1 }, (_, i) => ({ x: 10 + (i % 20), y: 2 }));
    expect(decodeTrialShareCode(rawEncode({ ...base, cones: tooManyCones }))).toMatchObject({ ok: false });
    // Too many traffic loops
    const tooManyTraffic = Array.from({ length: CUSTOM_TRIAL_MAX_TRAFFIC + 1 }, () => ({
      path: [{ x: 40, y: 20 }, { x: 40, y: 25 }],
      speed: 2,
    }));
    expect(decodeTrialShareCode(rawEncode({ ...base, traffic: tooManyTraffic }))).toMatchObject({ ok: false });
  });

  it('rejects levels made unroutable by cones, blocked traffic, or impossible battery', () => {
    const slc1 = trialLevel('slc-1')!;
    // Wall off the start tile (35,11) completely with 4 surrounding cones so A* fails!
    const boxedIn: TrialLevel = {
      ...slc1,
      cones: [
        { x: 34, y: 11 },
        { x: 36, y: 11 },
        { x: 35, y: 10 },
        { x: 35, y: 12 },
      ],
    };
    expect(validateCustomTrialLevel(boxedIn)).toMatchObject({ ok: false });
    expect(() => encodeTrialShareCode(boxedIn)).toThrow();

    // Cone placed directly on pickup access tile of F1-2 (41,6)
    const blockedPickup: TrialLevel = {
      ...slc1,
      cones: [{ x: 41, y: 6 }],
    };
    expect(validateCustomTrialLevel(blockedPickup)).toMatchObject({ ok: false });

    // Traffic path cutting through a rack tile (42,6)
    const badTraffic: TrialLevel = {
      ...slc1,
      traffic: [{ path: [{ x: 42, y: 3 }, { x: 42, y: 10 }], speed: 2 }],
    };
    expect(validateCustomTrialLevel(badTraffic)).toMatchObject({ ok: false });

    // Impossible battery (cannot reach any charger or finish)
    const deadBattery: TrialLevel = {
      ...slc1,
      battery: {
        start: 1,
        perTile: 2.0,
        chargers: [{ x: 22, y: 40 }],
      },
    };
    expect(validateCustomTrialLevel(deadBattery)).toMatchObject({ ok: false });
  });
});
