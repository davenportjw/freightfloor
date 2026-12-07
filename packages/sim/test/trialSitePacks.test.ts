import { describe, expect, it } from 'vitest';
import {
  ABQ_TRIAL_LEVELS,
  ALL_TRIAL_LEVELS,
  PHX_TRIAL_LEVELS,
  PLATINUM_MULT,
  REGIONAL_SITE_PACKS,
  SITE_PACK_TRIAL_LEVELS,
  SLC_TRIAL_LEVELS,
  STAR_2,
  TRIAL_BAY_REACH,
  TRIAL_LEVELS,
  TRIAL_REACH,
  computeTrialMedal,
  createTrial,
  findPath,
  isBlocked,
  trafficTiles,
  trialDropTargets,
  trialLevel,
  trialLevelsForPack,
  trialPackId,
  trialSiteId,
  validateGhostRun,
  weeklyFeaturedTrialFor,
  type Point,
} from '../src/index.js';
import { recordGuided, runOf } from './trialDriver.js';

const key = (p: Point): string => `${p.x},${p.y}`;

describe('Multi-Site Floor Trials catalogue', () => {
  it('exposes 18 Denver levels + 18 regional site levels = 36 unique built-in levels', () => {
    expect(TRIAL_LEVELS).toHaveLength(18);
    expect(SLC_TRIAL_LEVELS).toHaveLength(6);
    expect(PHX_TRIAL_LEVELS).toHaveLength(6);
    expect(ABQ_TRIAL_LEVELS).toHaveLength(6);
    expect(SITE_PACK_TRIAL_LEVELS).toHaveLength(18);
    expect(ALL_TRIAL_LEVELS).toHaveLength(36);

    const ids = ALL_TRIAL_LEVELS.map((l) => l.id);
    expect(new Set(ids).size).toBe(36);

    expect(SLC_TRIAL_LEVELS.map((l) => l.id)).toEqual(['slc-1', 'slc-2', 'slc-3', 'slc-4', 'slc-5', 'slc-6']);
    expect(PHX_TRIAL_LEVELS.map((l) => l.id)).toEqual(['phx-1', 'phx-2', 'phx-3', 'phx-4', 'phx-5', 'phx-6']);
    expect(ABQ_TRIAL_LEVELS.map((l) => l.id)).toEqual(['abq-1', 'abq-2', 'abq-3', 'abq-4', 'abq-5', 'abq-6']);

    expect(REGIONAL_SITE_PACKS['slc-2']).toBe(SLC_TRIAL_LEVELS);
    expect(REGIONAL_SITE_PACKS['phx-3']).toBe(PHX_TRIAL_LEVELS);
    expect(REGIONAL_SITE_PACKS['abq-4']).toBe(ABQ_TRIAL_LEVELS);

    expect(trialLevelsForPack('den-1')).toHaveLength(18);
    expect(trialLevelsForPack('slc-2')).toHaveLength(6);
    expect(trialLevelsForPack('phx-3')).toHaveLength(6);
    expect(trialLevelsForPack('abq-4')).toHaveLength(6);
    expect(trialLevelsForPack('custom')).toHaveLength(0);

    for (const level of ALL_TRIAL_LEVELS) {
      expect(trialLevel(level.id)).toBe(level);
    }
  });

  it('defaults Denver levels to den-1 and tags regional packs with their exact siteId and packId', () => {
    for (const l of TRIAL_LEVELS) {
      expect(trialSiteId(l)).toBe('den-1');
      expect(trialPackId(l)).toBe('den-1');
    }
    for (const l of SLC_TRIAL_LEVELS) {
      expect(l.siteId).toBe('slc-2');
      expect(l.packId).toBe('slc-2');
    }
    for (const l of PHX_TRIAL_LEVELS) {
      expect(l.siteId).toBe('phx-3');
      expect(l.packId).toBe('phx-3');
    }
    for (const l of ABQ_TRIAL_LEVELS) {
      expect(l.siteId).toBe('abq-4');
      expect(l.packId).toBe('abq-4');
    }
  });
});

describe.each(SITE_PACK_TRIAL_LEVELS.map((l) => [l.id, l] as const))(
  'Regional trial %s map validity & solvability',
  (id, level) => {
    const tr = createTrial(id);
    const w = tr.world;
    const m = w.map;
    const start = { x: level.start.x, y: level.start.y };

    const bayDrop = (bayId: string): Point => {
      const b = m.bays.find((x) => x.id === bayId)!;
      for (const t of b.tiles) {
        for (const [dx, dy] of [
          [-1, 0],
          [0, -1],
          [0, 1],
          [1, 0],
        ]) {
          if (!isBlocked(w, t.x + dx, t.y + dy)) return { x: t.x + dx, y: t.y + dy };
        }
      }
      throw new Error(`No drop tile for ${bayId} on ${m.siteId}`);
    };

    const pickups = w.orders.map((o) => ({ x: o.slot.ax, y: o.slot.ay }));
    const drops = w.orders.map((o) => (o.putaway ? { x: o.putaway.ax, y: o.putaway.ay } : bayDrop(o.bay)));

    it('builds on the exact regional site map with valid rack IDs, bays, docks, and drop targets', () => {
      expect(w.siteId).toBe(level.siteId);
      expect(m.siteId).toBe(level.siteId);
      for (const p of level.pallets) {
        expect(Boolean(p.rack) !== Boolean(p.from), JSON.stringify(p)).toBe(true);
        expect(Boolean(p.bay) !== Boolean(p.to), JSON.stringify(p)).toBe(true);
        if (p.rack) expect(m.racks.some((r) => r.id === p.rack), `rack ${p.rack}`).toBe(true);
        if (p.to) expect(m.racks.some((r) => r.id === p.to), `putaway ${p.to}`).toBe(true);
        if (p.bay) expect(m.bays.some((b) => b.id === p.bay), `bay ${p.bay}`).toBe(true);
        if (p.from) {
          expect(
            m.westDocks.some((d) => d.id === p.from) || m.bays.some((b) => b.id === p.from),
            `dock ${p.from}`,
          ).toBe(true);
        }
      }
      expect(w.orders).toHaveLength(level.pallets.length);
      expect(new Set(pickups.map(key)).size).toBe(pickups.length);

      const targets = trialDropTargets(level);
      for (const o of w.orders) {
        if (o.putaway) {
          expect(targets).toContainEqual({
            x: o.putaway.ax,
            y: o.putaway.ay,
            kind: 'stow',
            id: o.putaway.rackId,
            reach: TRIAL_REACH,
          });
        } else {
          const bay = m.bays.find((b) => b.id === o.bay)!;
          for (const t of bay.tiles) {
            expect(targets).toContainEqual({
              x: t.x,
              y: t.y,
              kind: 'bay',
              id: o.bay,
              reach: TRIAL_BAY_REACH,
            });
          }
        }
      }
    });

    it('has valid non-blocked start, cones, spills, chargers, windows, traffic, and finite positive par', () => {
      expect(isBlocked(w, start.x, start.y)).toBe(false);
      expect(Number.isFinite(tr.state.par)).toBe(true);
      expect(tr.state.par).toBeGreaterThan(5);

      const keep = new Set([key(start), ...pickups.map(key), ...drops.map(key)]);
      for (let i = 0; i < pickups.length; i++) {
        expect(isBlocked(w, pickups[i].x, pickups[i].y), `pickup ${i}`).toBe(false);
        expect(findPath(w, start.x, start.y, pickups[i].x, pickups[i].y), `start->pickup ${i}`).not.toBeNull();
        expect(findPath(w, pickups[i].x, pickups[i].y, drops[i].x, drops[i].y), `pickup->drop ${i}`).not.toBeNull();
      }

      for (const c of level.cones ?? []) {
        expect(m.staticBlock[c.y * m.w + c.x], `cone on wall ${key(c)}`).toBe(0);
        expect(keep.has(key(c)), `cone on key tile ${key(c)}`).toBe(false);
        expect(w.cones.has(key(c))).toBe(true);
      }

      for (const s of level.spills ?? []) {
        expect(isBlocked(w, s.x, s.y), `spill ${key(s)}`).toBe(false);
      }

      if (level.battery) {
        expect(level.battery.chargers.length).toBeGreaterThan(0);
        for (const c of level.battery.chargers) {
          expect(m.chargers.some((mc) => mc.x === c.x && mc.y === c.y), `charger ${key(c)}`).toBe(true);
          expect(findPath(w, start.x, start.y, c.x, c.y), `charger route ${key(c)}`).not.toBeNull();
        }
      }

      for (const [bay, win] of Object.entries(level.windows ?? {})) {
        expect(m.bays.some((b) => b.id === bay), `window bay ${bay}`).toBe(true);
        expect(win.open).toBeGreaterThan(0);
        expect(win.open).toBeLessThan(win.period);
      }

      for (const tk of level.traffic ?? []) {
        expect(tk.path.length).toBeGreaterThanOrEqual(2);
        expect(tk.speed).toBeGreaterThan(0);
        tk.path.forEach((a, idx) => {
          const b = tk.path[(idx + 1) % tk.path.length];
          expect(a.x === b.x || a.y === b.y, 'axis-aligned traffic').toBe(true);
        });
        for (const t of trafficTiles(tk)) {
          expect(isBlocked(w, t.x, t.y), `traffic blocked ${key(t)}`).toBe(false);
          expect(keep.has(key(t)), `traffic on key tile ${key(t)}`).toBe(false);
        }
      }

      if (level.visibility !== undefined) {
        expect(level.visibility).toBeGreaterThanOrEqual(3);
        expect(level.visibility).toBeLessThanOrEqual(10);
      }
    });

    it('is fully clearable cleanly with real physics and passes ghost plausibility validation', () => {
      const fresh = createTrial(id);
      const { rec, log } = recordGuided(fresh);
      const diag = `${id}: status=${fresh.state.status} t=${fresh.state.t} par=${fresh.state.par} ratio=${(fresh.state.t / fresh.state.par).toFixed(2)} strikes=${fresh.state.strikes} deliv=${fresh.state.delivered}/${fresh.state.total} log=${JSON.stringify(log)} ev=${fresh.state.events.filter((e) => !['pick', 'drop', 'stow', 'won'].includes(e.kind)).map((e) => `${e.kind}@${e.t}`).join(',')}`;
      expect(fresh.state.status, diag).toBe('won');
      expect(fresh.state.strikes, diag).toBe(0);
      expect(fresh.state.stars, diag).toBeGreaterThanOrEqual(2);
      expect(fresh.state.t, diag).toBeLessThanOrEqual(fresh.state.par * STAR_2);
      expect(fresh.state.medal, diag).toBe(computeTrialMedal(fresh.state.t, fresh.state.par, fresh.state.strikes));
      if (fresh.level.battery) expect(log.charges, diag).toBeGreaterThanOrEqual(1);

      const ghostRun = runOf(fresh, rec);
      expect(validateGhostRun(ghostRun), diag).toMatchObject({ ok: true });
    });
  },
);

describe('Platinum medal and Weekly Featured Trial', () => {
  it('computeTrialMedal awards platinum at <= par * 0.85 with 0 strikes and maps gold/silver/bronze/none', () => {
    expect(PLATINUM_MULT).toBe(0.85);
    expect(computeTrialMedal(8.5, 10, 0)).toBe('platinum');
    expect(computeTrialMedal(8.0, 10, 0)).toBe('platinum');
    // Fast time with 1 strike cannot be platinum (capped at 2★ silver).
    expect(computeTrialMedal(8.0, 10, 1)).toBe('silver');
    // Just above platinum threshold with 0 strikes is gold (3★).
    expect(computeTrialMedal(8.6, 10, 0)).toBe('gold');
    expect(computeTrialMedal(12.5, 10, 0)).toBe('gold');
    expect(computeTrialMedal(15.0, 10, 0)).toBe('silver');
    expect(computeTrialMedal(25.0, 10, 0)).toBe('bronze');
    expect(computeTrialMedal(10.0, 10, 2)).toBe('bronze');
    expect(computeTrialMedal(10.0, 10, 3)).toBe('none');
    expect(computeTrialMedal(0, 10, 0)).toBe('none');
    expect(computeTrialMedal(NaN, 10, 0)).toBe('none');
  });

  it('weeklyFeaturedTrialFor deterministically rotates across all 36 levels by UTC ISO week', () => {
    const mon = Date.UTC(2026, 0, 5, 0, 0, 0); // 2026-W02 Monday
    const sun = Date.UTC(2026, 0, 11, 23, 59, 59); // same ISO week Sunday
    const a = weeklyFeaturedTrialFor(mon);
    const b = weeklyFeaturedTrialFor(sun);
    expect(a.weekKey).toBe('2026-W02');
    expect(b.weekKey).toBe('2026-W02');
    expect(a.levelId).toBe(b.levelId);
    expect(a.siteId).toBe(trialSiteId(a.level));

    // 36 consecutive weeks visit every single built-in level exactly once across all 4 sites.
    const seen = new Set<string>();
    const sites = new Set<string>();
    for (let w = 0; w < 36; w++) {
      const f = weeklyFeaturedTrialFor(mon + w * 7 * 86_400_000);
      expect(f.weekKey).toMatch(/^\d{4}-W\d{2}$/);
      seen.add(f.levelId);
      sites.add(f.siteId);
    }
    expect(seen.size).toBe(36);
    expect(sites).toEqual(new Set(['den-1', 'slc-2', 'phx-3', 'abq-4']));

    // Week 36 wraps cleanly back to week 0's level.
    expect(weeklyFeaturedTrialFor(mon + 36 * 7 * 86_400_000).levelId).toBe(a.levelId);
  });
});
