import type { BaseSiteId, TrialPackId } from '@warehouse/protocol';
import type { TrialBattery, TrialTraffic, TrialWindow } from './trialMechanics.js';
import type { Point } from './types.js';

/**
 * One pallet to move. Exactly one source (`rack` or `from`) and one destination (`bay` or `to`):
 * - outbound pick: `{ rack, bay }` (levels 1–6)
 * - inbound putaway: `{ from, to }`, from a dock to a marked rack slot
 * - cross-dock: `{ from, bay }`, from an inbound dock straight to an outbound bay
 */
export interface TrialPallet {
  /** Source rack tile id (`map.racks[].id`, e.g. `H2-3`); the pallet waits on its access tile. */
  rack?: string;
  /** Inbound source: a west receiving dock (`W1`–`W4`) or bay id; the pallet waits on the dock apron. */
  from?: string;
  /** Outbound bay id the pallet must reach (e.g. `E2`). */
  bay?: string;
  /** Putaway destination rack id: stow the pallet at that rack's access tile. */
  to?: string;
  /** Glass: the stack tips at FRAGILE_SWAY_LIMIT and a fallen glass pallet fails the level. */
  fragile?: boolean;
  /** Heavy: steadies the stack from the bottom, tips it sooner from the top. */
  heavy?: boolean;
}

export interface TrialLevel {
  id: string;
  num: number;
  name: string;
  /** One-line objective shown on the level card. */
  blurb: string;
  /** Teaching hint shown when the level starts. */
  tip: string;
  start: { x: number; y: number; angle: number };
  pallets: TrialPallet[];
  /** Max pallets the forks may carry at once (1–3). */
  stackMax: 1 | 2 | 3;
  /** Hard strikes a rack survives before it falls (default 2: warn, then fall). */
  rackHp?: number;
  /** Wet-floor tiles placed at level start. */
  spills?: Point[];
  /**
   * Par multiplier (default 1): above 1 for hazards that force slower or longer lines, below 1
   * to tighten par where long straights or window waits make the reference route generous.
   */
  parScale?: number;
  /** Pre-placed cones (blocked tiles) that narrow the aisles. */
  cones?: Point[];
  /** Battery budget; without it the truck never runs flat. */
  battery?: TrialBattery;
  /** Timed acceptance windows per bay id; unlisted bays are always open. */
  windows?: Record<string, TrialWindow>;
  /** Scripted AI forklifts on deterministic loops; touching one is a strike. */
  traffic?: TrialTraffic[];
  /** Client-only: visibility radius in tiles (Lights Out fog). The sim ignores it. */
  visibility?: number;
  /**
   * Rules revision (default 1). Bump it whenever a change to this level (start, pallets, hazards,
   * par) would make old runs incomparable; shared ghost runs are keyed by `trialRev(level)`.
   */
  rev?: number;
  /** Regional warehouse map this level runs on (defaults to `'den-1'`). */
  siteId?: BaseSiteId;
  /** Trial pack tab this level belongs to (defaults to `siteId ?? 'den-1'`). */
  packId?: TrialPackId;
}
