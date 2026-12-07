import { dailyNumber, isTimedRun } from '@warehouse/protocol';
import {
  type Card,
  CARD_TYPE_IDS,
  type CardModifiers,
  type CardOption,
  type CardPerk,
  type CardRarity,
  type DecisionRequest,
  type FareRating,
  INCIDENT_PENALTY,
  type Order,
  type Vehicle,
  type World,
} from '../types.js';
import { KINDS } from '../map.js';
import {
  BLITZ_DEAL_SIZE,
  BLITZ_DECK,
  CONTRACT_RESERVE_MIN,
  GHOST_RATIO,
  HAND_LIMIT,
  HIGH_ROLLER_BONUS,
  LAST_CALL_MIN,
  LONG_PAR_MIN,
  PRECISION_FROM_SPEED,
  PRECISION_TO_SPEED,
  RIVAL_GRUDGE_MIN,
  SHORT_PAR_MAX,
  TRAILER_CLOSER_PTS,
  WILD_CHANCE,
} from './constants.js';
import { emit, rng, shiftIndex } from './rng.js';
import {
  addPts,
  assignRival,
  buildAgentContext,
  contractReserveMin,
  handKey,
  hasRuleCard,
  inLastCall,
  ownsHandKey,
  RULE_CARD_TITLES,
  runWindowMin,
  valueTotal,
} from './helpers.js';
import { dailyFor, worldDayKey } from './daily.js';
import { postOrder } from './orders.js';

// ---------- Contract & Skill Cards ----------
function mkRoute(
  w: World,
  zone: string,
  bayId: string,
  n: number,
  starter?: boolean,
): Card {
  const far = w.map.zoneFar[zone] ?? 20;
  const kind = w.map.zoneKind[zone] ?? 'ambient';
  const dist = w.map.w - 2 - far;
  return {
    id: `c${++w.cardSeq}`,
    type: 'route',
    zone,
    bay: bayId,
    goal: n,
    progress: 0,
    status: 'offer',
    starter: !!starter,
    pts: starter ? 10 : 10 + Math.round(dist / 3) + KINDS[kind].bonus,
    title: `${n > 1 ? n + ' pallets' : '1 pallet'}: Zone ${zone} (${KINDS[kind].short}) → Bay ${bayId}`,
    desc: `${starter ? 'Starter. ' : ''}Purple pallets are reserved for you for ${CONTRACT_RESERVE_MIN} min (at most a third of a blitz run), then rivals can poach them.`,
    rarity: 'common',
    perk: { reachBonus: 0.1 },
    modifiers: { reachBonus: 0.1 },
  };
}

interface SkillTemplate {
  type: Card['type'];
  goal: number;
  pts: number;
  title: string;
  desc: string;
  /** Perk granted once the card is completed (wild cards have none). */
  perk?: CardPerk;
  /**
   * Legacy active modifiers (no perk): apply while the card is active, as before
   * the fare/perk rework. Used by the user-added cards below.
   */
  modifiers?: Partial<CardModifiers>;
  rarity?: CardRarity;
  /** Never dealt to AI agents. */
  humanOnly?: boolean;
  feasible?: (w: World) => boolean;
}

/** Flat bonus per Speedy trip inside the Last Call window. */
export const LAST_CALL_PTS = 10;

const batchFeasible = (w: World): boolean => {
  const c: Record<string, number> = {};
  w.orders.forEach((o) => {
    if (o.state !== 'picked') c[o.bay] = (c[o.bay] || 0) + 1;
  });
  return Object.values(c).some((n) => n >= 2);
};

/**
 * Dealable skill cards. Goals are about how you drive; the perk is the reward and
 * only applies once the card is done. Phase-3 order-choice cards (long_haul,
 * local_hero, poacher, rival_grudge, ghost_hunter) are dealt too.
 */
export const SKILLS: SkillTemplate[] = [
  {
    type: 'quick',
    goal: 2,
    pts: 20,
    title: 'Speed Demon',
    desc: 'Land 2 Speedy deliveries (≤ 0.8× par). Perk: +8% speed.',
    perk: { speedMul: 1.08 },
  },
  {
    type: 'ontime',
    goal: 5,
    pts: 25,
    title: 'No Slowpokes',
    desc: '5 deliveries in a row without a Slow rating (a Slow resets progress). Perk: +5% speed, +0.1 reach.',
    perk: { speedMul: 1.05, reachBonus: 0.1 },
  },
  {
    type: 'batch',
    goal: 1,
    pts: 20,
    title: 'Carpool',
    desc: 'Deliver 2+ pallets to the same bay in one drop. Perk: +0.2 reach.',
    perk: { reachBonus: 0.2 },
    feasible: batchFeasible,
  },
  {
    type: 'clean',
    goal: 1,
    pts: 20,
    title: 'Clean Shift',
    desc: 'Finish the run without causing a crash. Perk: −15% battery drain.',
    perk: { batteryDrainMul: 0.85 },
  },
  {
    type: 'charge',
    goal: 1,
    pts: 15,
    title: 'Juice Saver',
    desc: 'Finish the run above 40% battery. Perk: −15% battery drain.',
    perk: { batteryDrainMul: 0.85 },
  },
  {
    type: 'overdrive',
    goal: 2,
    pts: 10,
    title: 'Overdrive',
    desc: 'Deliver 2 pallets. Perk: +15% speed.',
    perk: { speedMul: 1.15 },
  },
  {
    type: 'long_reach',
    goal: 2,
    pts: 10,
    title: 'Long Reach',
    desc: 'Deliver 2 pallets. Perk: +0.35 tile pick/drop reach.',
    perk: { reachBonus: 0.35 },
  },
  {
    type: 'eco_cell',
    goal: 2,
    pts: 10,
    title: 'Eco Cell',
    desc: 'Deliver 2 pallets. Perk: −25% battery drain.',
    perk: { batteryDrainMul: 0.75 },
  },
  {
    type: 'trailer_closer',
    goal: 2,
    pts: 25,
    title: 'Trailer Closer',
    desc: `Drop the pallet that fills a trailer, twice (+${TRAILER_CLOSER_PTS} pts and a combo step each time). Perk: +0.1 reach.`,
    perk: { reachBonus: 0.1 },
  },
  {
    type: 'crazy_stop',
    goal: 3,
    pts: 15,
    title: 'Crazy Stop',
    desc: `Brake hard from top speed (>${PRECISION_FROM_SPEED}) to a stop (<${PRECISION_TO_SPEED}) inside the reach ring, then pick or drop. 3 times. Perk: forks work 1.5× faster.`,
    perk: { forkLiftMul: 1.5 },
    humanOnly: true,
  },
  {
    type: 'combo_king',
    goal: 1,
    pts: 30,
    title: 'Combo King',
    desc: 'Reach a ×2.0 combo. Perk: your combo never resets below ×1.2.',
    perk: { comboFloor: 1 },
    humanOnly: true,
  },
  {
    type: 'beat_planner',
    goal: 3,
    pts: 30,
    title: 'Beat the Planner',
    desc: 'Finish 3 loaded legs in ≤ 0.8× the planner’s par time. Perk: +0.15 reach.',
    perk: { reachBonus: 0.15 },
    humanOnly: true,
  },
  {
    type: 'high_roller',
    goal: 4,
    pts: 20,
    title: 'High Roller',
    desc: `Wild. +${Math.round(HIGH_ROLLER_BONUS * 100)}% trip points while active; 4 deliveries without a crash pays +20. A crash costs an extra ${INCIDENT_PENALTY} pts and burns the card.`,
    perk: {},
    rarity: 'wild',
  },
  {
    type: 'double_nothing',
    goal: 3,
    pts: 40,
    title: 'Double or Nothing',
    desc: 'Wild. 3 Speedy deliveries in a row pays +40. Any non-Speedy delivery burns the card.',
    perk: {},
    rarity: 'wild',
  },
  {
    type: 'last_call',
    goal: 1,
    pts: 0,
    title: 'Last Call',
    desc: `Wild. +${LAST_CALL_PTS} pts per Speedy delivery in the final ${LAST_CALL_MIN} min of the shift (final third of a blitz run, if shorter). Burns if you land none.`,
    perk: {},
    rarity: 'wild',
  },
  // Phase 3: order-choice loop cards.
  {
    type: 'long_haul',
    goal: 2,
    pts: 30,
    title: 'Long Haul',
    desc: `Deliver 2 🔴 long-haul pallets (P0, or loaded par ≥ ${LONG_PAR_MIN} min). Perk: +8% speed.`,
    perk: { speedMul: 1.08 },
  },
  {
    type: 'local_hero',
    goal: 4,
    pts: 20,
    title: 'Local Hero',
    desc: `4 🟢 short hops in a row (loaded par ≤ ${SHORT_PAR_MAX} min); any other delivery resets progress. Perk: −10% battery drain.`,
    perk: { batteryDrainMul: 0.9 },
  },
  {
    type: 'poacher',
    goal: 2,
    pts: 25,
    title: 'Poacher',
    desc: 'Reserve 2 P0 orders (choose them before your rival takes them). Perk: +5% speed.',
    perk: { speedMul: 1.05 },
    humanOnly: true,
  },
  {
    type: 'rival_grudge',
    goal: 1,
    pts: 30,
    title: 'Rival Grudge',
    desc: `Wild. Out-deliver your AI rival over the next ${RIVAL_GRUDGE_MIN} min (a third of a blitz run, if shorter): +30 and +5% speed. Lose and your rival taunts you.`,
    perk: { speedMul: 1.05 },
    rarity: 'wild',
    humanOnly: true,
  },
  {
    type: 'ghost_hunter',
    goal: 1,
    pts: 25,
    title: 'Ghost Hunter',
    desc: `Wild. Beat the ghost planner by ≥ 30% on one loaded leg (≤ ${GHOST_RATIO}× par): +25.`,
    perk: {},
    rarity: 'wild',
    humanOnly: true,
  },
  // User-added cards, converted to unlock-on-completion perks. Goals and progress
  // rules are their originals (see TRIP_TIME_CARD / ON_TIME_COUNT_CARD). Payout
  // bonuses were dropped (High Roller is the only payout multiplier).
  {
    type: 'quick',
    goal: 2,
    pts: 25,
    title: 'Turbo Courier',
    desc: 'Deliver 2 pallets within 6 min of pickup. Perk: +18% speed.',
    perk: { speedMul: 1.18 },
  },
  {
    type: 'batch',
    goal: 1,
    pts: 20,
    title: 'Tele-Fork Extension',
    desc: 'Deliver a 2-pallet batch. Perk: +0.5 tile pickup/drop reach, +2%/s charger speed.',
    perk: { reachBonus: 0.5, chargeBonus: 2 },
    feasible: batchFeasible,
  },
  {
    type: 'charge',
    goal: 1,
    pts: 15,
    title: 'Regen Capacitor',
    desc: 'Finish the run above 40% battery. Perk: −35% boost drain, +4%/s charger speed.',
    perk: { drainMul: 0.65, chargeBonus: 4 },
  },
  {
    type: 'ontime',
    goal: 3,
    pts: 30,
    title: 'Priority Broker',
    desc: 'Deliver 3 on-time pallets. Perk: +0.15 tile pickup/drop reach.',
    perk: { reachBonus: 0.15 },
  },
  // Wave 1 rule-bending skill cards.
  {
    type: 'crazy_stop',
    goal: 2,
    pts: 20,
    title: 'Drift Capacitor',
    desc: 'Land 2 Crazy Stops. Rule-bender: Crazy Stops restore +12% battery (active & unlocked).',
    perk: { chargeBonus: 2 },
    humanOnly: true,
  },
  {
    type: 'overdrive',
    goal: 2,
    pts: 15,
    title: 'Slipstream',
    desc: 'Deliver 2 pallets. Rule-bender: driving within 2.5 tiles behind a moving truck grants +18% speed with zero boost drain.',
    perk: { speedMul: 1.05 },
  },
  {
    type: 'ghost_hunter',
    goal: 3,
    pts: 35,
    title: 'Glass Cannon',
    desc: 'Wild. All cargo uses fragile sway cap (0.65), but every Speedy fare pays 2×. Land 3 Speedy fares without dropping a pallet.',
    perk: {},
    rarity: 'wild',
    humanOnly: true,
  },
  {
    type: 'batch',
    goal: 1,
    pts: 20,
    title: 'Magnet Forks',
    desc: 'Deliver a 2+ pallet Carpool batch. Rule-bender: +0.5 reach & auto-claims nearest open same-bay Carpool pallet on pickup when a fork slot is free.',
    perk: { reachBonus: 0.5 },
    feasible: batchFeasible,
  },
];

const mkSkill = (w: World, s: SkillTemplate): Card => ({
  id: `c${++w.cardSeq}`,
  type: s.type,
  goal: s.goal,
  progress: 0,
  status: 'offer',
  pts: s.pts,
  title: s.title,
  desc: s.desc,
  rarity: s.rarity ?? 'common',
  ...(s.humanOnly ? { humanOnly: true } : {}),
  ...(s.perk
    ? { perk: { ...s.perk }, modifiers: { ...s.perk } }
    : { modifiers: { ...s.modifiers } }),
});

/** The human vehicle driving for a hand key, if any. */
function humanForHand(w: World, player: string): Vehicle | undefined {
  return w.vehicles.find((x) => x.human && ownsHandKey(x, player));
}

/**
 * Throw away a human's current hand (releasing any route-contract pallets it reserved)
 * and deal a fresh opening hand for the vehicle's current run mode.
 */
export function redealRunHand(w: World, v: Vehicle): void {
  const key = w.cards[handKey(v)] ? handKey(v) : v.driver && w.cards[v.driver] ? v.driver : handKey(v);
  discardHand(w, key);
  dealCards(w, key);
}

/** Throw away a hand's cards and offer, releasing the route-contract pallets it reserved. */
export function discardHand(w: World, key: string): void {
  const h = w.cards[key];
  if (h) {
    const ids = new Set<string>([...h.cards, ...(h.offer ?? [])].map((c) => c.id));
    for (const o of w.orders) {
      if (!o.card || !ids.has(o.card)) continue;
      o.card = null;
      o.reservedFor = null;
      delete o.reservedUntil;
    }
    h.cards = [];
    h.offer = null;
    delete h.pick;
    h.shift = -1;
  }
}

export function dealCards(w: World, player = 'you', isRedraw = false) {
  const h = (w.cards[player] ??= { shift: -1, offer: null, cards: [] });
  const si = shiftIndex(w.t);
  const hv = humanForHand(w, player);
  const blitz = isTimedRun(hv?.runMode);
  if (blitz && isRedraw) return h; // Blitz/Daily: dealt once at run start, no replacement offers.
  if (!isRedraw) {
    if (h.shift === si && (h.offer || h.cards.length)) return h;
    h.shift = si;
    h.cards = [];
  } else {
    if (h.offer) return h;
    h.shift = si;
  }
  if (hv?.runMode === 'daily') {
    // Daily Shift: the day's shared titles (seeded per day, never from w.rngState).
    const deal = dailyFor(hv.dailyKey ?? worldDayKey(w));
    const offer = deal.cards
      .map((title) => SKILLS.find((s) => s.title === title))
      .filter((s): s is (typeof SKILLS)[number] => Boolean(s))
      .map((s) => mkSkill(w, s));
    h.offer = offer;
    delete h.pick;
    w.totals.cardDeals++;
    emit(w, 'card', `Daily Shift #${dailyNumber(deal.dayKey)} cards dealt. Keep at least one.`, {
      player,
    });
    return h;
  }
  if (blitz) {
    const pool = SKILLS.filter((s) => (BLITZ_DECK as readonly string[]).includes(s.title));
    const offer: Card[] = [];
    while (offer.length < BLITZ_DEAL_SIZE && pool.length) {
      offer.push(mkSkill(w, pool.splice(Math.floor(rng(w) * pool.length), 1)[0]));
    }
    h.offer = offer;
    delete h.pick;
    w.totals.cardDeals++;
    emit(w, 'card', 'Blitz cards dealt. Keep at least one.', { player });
    return h;
  }
  const activeTitles = new Set(
    h.cards.filter((c) => c.status === 'active').map((c) => c.title),
  );
  const offer: Card[] = [];
  const pool: Array<() => Card> = [];
  const zones = Object.keys(w.map.zoneFar);
  if (!isRedraw && w.totals.cardDeals === 0 && zones.includes('U')) {
    offer.push(mkRoute(w, 'U', 'E5', 1, true));
  }
  const regularBays = w.map.bays.filter((b) => !b.isTransferBay && b.id !== 'RET');
  const bayPool = regularBays.length ? regularBays : w.map.bays;
  for (let i = 0; i < 2 && zones.length > 0; i++) {
    pool.push(() => {
      const z = zones.splice(Math.floor(rng(w) * zones.length), 1)[0] || 'A';
      const b = bayPool[Math.floor(rng(w) * bayPool.length)].id;
      return mkRoute(w, z, b, 2);
    });
  }
  SKILLS.forEach((s) => {
    if (s.rarity === 'wild') return;
    if (activeTitles.has(s.title)) return;
    if (!s.feasible || s.feasible(w)) pool.push(() => mkSkill(w, s));
  });
  // Replacement draws (after a card completes / is lost) offer 1-of-2.
  const size = isRedraw ? 2 : 3;
  const holdsWild = h.cards.some((c) => c.status === 'active' && c.rarity === 'wild');
  const wilds = SKILLS.filter((s) => s.rarity === 'wild' && !activeTitles.has(s.title));
  const wildSlot = !holdsWild && wilds.length > 0 && rng(w) < WILD_CHANCE;
  while (offer.length < size - (wildSlot ? 1 : 0) && pool.length) {
    offer.push(pool.splice(Math.floor(rng(w) * pool.length), 1)[0]());
  }
  if (wildSlot) offer.push(mkSkill(w, wilds[Math.floor(rng(w) * wilds.length)]));
  h.offer = offer;
  if (isRedraw) h.pick = 1;
  else delete h.pick;
  w.totals.cardDeals++;
  emit(
    w,
    'card',
    isRedraw
      ? 'Replacement card offer ready: pick 1 of 2.'
      : 'New contract cards dealt. Keep at least one.',
    { player },
  );
  return h;
}

export function keepCards(w: World, player: string, ids: string[]): string | null {
  const h = w.cards[player];
  if (!h || !h.offer) return 'No cards to keep.';
  const keep = h.offer.filter((c) => ids.includes(c.id));
  if (!keep.length) return 'Keep at least one card.';
  if (h.pick != null && keep.length > h.pick) return `Pick at most ${h.pick} card${h.pick === 1 ? '' : 's'}.`;
  const activeNow = h.cards.filter((c) => c.status === 'active');
  if (activeNow.length + keep.length > HAND_LIMIT) {
    return `Hand limit is ${HAND_LIMIT} active cards.`;
  }
  const wildsHeld = activeNow.filter((c) => c.rarity === 'wild').length;
  if (wildsHeld + keep.filter((c) => c.rarity === 'wild').length > 1) {
    return 'You can hold at most one wild card.';
  }
  h.offer = null;
  delete h.pick;
  keep.forEach((c) => {
    c.status = 'active';
    if (c.type === 'route' && c.zone && c.bay) {
      const ownerV = w.vehicles.find((x) => ownsHandKey(x, player));
      const reserveMin = contractReserveMin(ownerV);
      let n = 0;
      for (let i = 0; i < c.goal; i++) {
        const o = postOrder(w, { zone: c.zone, bayId: c.bay, card: c.id });
        if (o) {
          // Reserved for the card owner; rivals may poach after the window.
          o.reservedFor = player;
          o.reservedUntil = Math.round((w.t + reserveMin) * 100) / 100;
          n++;
        }
      }
      if (!n) {
        emit(w, 'card', `No free pickup slot in Zone ${c.zone}, so "${c.title}" was voided.`);
        return;
      }
      c.goal = n;
    }
    if (c.type === 'rival_grudge') {
      const ownerV = w.vehicles.find((x) => ownsHandKey(x, player));
      if (!startRivalGrudge(w, c, ownerV)) {
        emit(w, 'card', `No AI rival on this floor, so "${c.title}" was voided.`, { player });
        return;
      }
    }
    h.cards.push(c);
  });
  // Drive-first: keeping cards never starts the Blitz clock (see startBlitzClock).
  emit(w, 'card', `Contracts accepted: ${keep.map((c) => c.title).join(' · ')}`, { player });
  return null;
}

export function dealShiftCards(w: World, targetAgentId?: string): DecisionRequest[] {
  const si = shiftIndex(w.t);
  const requests: DecisionRequest[] = [];
  const agents = targetAgentId
    ? w.vehicles.filter((v) => v.id === targetAgentId && !v.human)
    : w.vehicles.filter((v) => !v.human);

  if (!targetAgentId) {
    if (w.aiShift === si) return requests;
    w.aiShift = si;
  }

  for (const v of agents) {
    if (v.brainError) continue;
    const h = (w.cards[v.id] ??= { shift: -1, offer: null, cards: [], ai: true });
    if (!targetAgentId && h.shift === si && (h.offer || h.cards.length)) continue;
    h.shift = si;
    h.cards = [];
    // humanOnly cards (built around beating the planner) are never dealt to AI.
    const pool = SKILLS.filter(
      (s) => !s.humanOnly && s.rarity !== 'wild' && (!s.feasible || s.feasible(w)),
    );
    const wilds = SKILLS.filter((s) => !s.humanOnly && s.rarity === 'wild');
    const wildSlot = wilds.length > 0 && rng(w) < WILD_CHANCE;
    const draw: Card[] = [];
    while (draw.length < 3 - (wildSlot ? 1 : 0) && pool.length) {
      const s = pool.splice(Math.floor(rng(w) * pool.length), 1)[0];
      draw.push(mkSkill(w, s));
    }
    if (wildSlot) draw.push(mkSkill(w, wilds[Math.floor(rng(w) * wilds.length)]));
    if (!draw.length) continue;
    h.offer = draw;

    // Remove any older pending card requests for this agent
    w.pendingDecisions = w.pendingDecisions.filter(
      (r) => !(r.agentId === v.id && r.kind === 'cards'),
    );

    const options: CardOption[] = draw.map((c) => ({
      id: c.id,
      cardType: c.type,
      pts: c.pts,
      goal: c.goal,
      title: c.title,
      desc: c.desc,
      modifiers: c.modifiers,
      rarity: c.rarity,
      perk: c.perk,
    }));

    const req: DecisionRequest = {
      id: `req-${++w.nextDecisionSeq}`,
      agentId: v.id,
      kind: 'cards',
      tIssued: w.t,
      deadline: Math.round((w.t + 60) * 10) / 10,
      persona: v.strategy,
      context: buildAgentContext(w, v),
      options,
    };
    w.pendingDecisions.push(req);
    requests.push(req);
  }
  return requests;
}

export const aiDealCards = dealShiftCards;

/** Per-pallet delivery record handed to card progress. */
export interface DeliverRec {
  o: Order;
  onTime: boolean;
  trip: number;
  rating?: FareRating;
  /** Loaded leg finished in ≤ SPEEDY_RATIO × par (ignores lateness). */
  beatPar?: boolean;
  /** Loaded leg finished in ≤ GHOST_RATIO × par (Ghost Hunter). */
  beatGhost?: boolean;
  /** 🔴 long haul / P0 pallet (Long Haul). */
  longHaul?: boolean;
  /** 🟢 short hop (Local Hero). */
  shortHop?: boolean;
  /** This pallet filled (closed) a regular trailer. */
  closer?: boolean;
}

/** Card types whose goal is simply "deliver N pallets". */
const PLAIN_DELIVERY_CARDS = new Set<string>(['overdrive', 'long_reach', 'eco_cell', 'high_roller']);

const KNOWN_CARD_TYPES = new Set<string>(CARD_TYPE_IDS);

/** `quick` card that progresses on trips ≤ 6 min (its original rule), not Speedy fares. */
const TRIP_TIME_CARD = 'Turbo Courier';

/** `ontime` card that counts on-time pallets cumulatively (its original rule). */
const ON_TIME_COUNT_CARD = 'Priority Broker';

export function finishCard(w: World, c: Card, v: Vehicle): void {
  c.status = 'done';
  c.completedAt = w.t;
  addPts(v, c.pts);
  if (v.human) {
    w.totals.cardsDone++;
    emit(w, 'card', `Contract done: ${c.title}. +${c.pts} pts (perk unlocked!)`, { vid: v.id });
  } else {
    w.totals.aiCardsDone++;
  }
}

function loseCard(w: World, c: Card, v: Vehicle, why: string): void {
  c.status = 'lost';
  if (v.human) emit(w, 'card', `Contract failed: ${c.title}. ${why}`, { vid: v.id, cardId: c.id });
}

/**
 * Replacement draw: when a human's hand drops below HAND_LIMIT active cards and no
 * offer is pending, offer 1-of-2 (kept through `keepCards`).
 */
export function autoRedrawIfNeeded(w: World, v: Vehicle | undefined): void {
  if (!v || !v.human || v.runFinished) return;
  const key = handKey(v);
  const h = w.cards[key] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h || h.offer) return;
  const activeCount = h.cards.filter((c) => c.status === 'active').length;
  if (activeCount < HAND_LIMIT) {
    dealCards(w, w.cards[key] ? key : (v.driver as string), true);
  }
}

export function cardsOnDeliver(w: World, v: Vehicle, recs: DeliverRec[]): void {
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let changedAny = false;
  h.cards.forEach((c) => {
    if (c.status !== 'active') return;
    switch (c.type) {
      case 'route':
        c.progress += recs.filter((r) => r.o.card === c.id).length;
        break;
      case 'batch':
        if (recs.length >= 2) c.progress = c.goal;
        break;
      case 'ontime':
        if (!c.perk || c.title === ON_TIME_COUNT_CARD) {
          // Priority Broker (and legacy cards): cumulative on-time deliveries.
          c.progress += recs.filter((r) => r.onTime).length;
          break;
        }
        // No Slowpokes: consecutive non-Slow deliveries; a Slow resets progress.
        for (const r of recs) {
          if (r.rating === 'slow' || (!r.rating && !r.onTime)) c.progress = 0;
          else c.progress++;
          if (c.progress >= c.goal) break;
        }
        break;
      case 'quick':
        if (!c.perk || c.title === TRIP_TIME_CARD) {
          // Turbo Courier (and legacy quick cards): delivered within N min of pickup.
          const maxTrip = c.title === TRIP_TIME_CARD ? 6 : 8;
          c.progress += recs.filter((r) => r.trip <= maxTrip).length;
          break;
        }
        c.progress += recs.filter((r) => r.rating === 'speedy').length;
        break;
      case 'trailer_closer':
        c.progress += recs.filter((r) => r.closer).length;
        break;
      case 'beat_planner':
        c.progress += recs.filter((r) => r.beatPar).length;
        break;
      case 'long_haul':
        c.progress += recs.filter((r) => r.longHaul).length;
        break;
      case 'local_hero':
        // Consecutive short hops; any other delivery resets progress.
        for (const r of recs) {
          c.progress = r.shortHop ? c.progress + 1 : 0;
          if (c.progress >= c.goal) break;
        }
        break;
      case 'ghost_hunter':
        if (c.title === RULE_CARD_TITLES.glassCannon) {
          c.progress += recs.filter((r) => r.rating === 'speedy').length;
        } else {
          c.progress += recs.filter((r) => r.beatGhost).length;
        }
        break;
      case 'double_nothing':
        for (const r of recs) {
          if (r.rating !== 'speedy') {
            loseCard(w, c, v, 'A non-Speedy delivery burned the gamble.');
            changedAny = true;
            return;
          }
          c.progress++;
          if (c.progress >= c.goal) break;
        }
        break;
      case 'last_call': {
        if (!inLastCall(w, v)) return;
        const n = recs.filter((r) => r.rating === 'speedy').length;
        if (n > 0) {
          c.progress += n;
          const pts = n * LAST_CALL_PTS;
          addPts(v, pts);
          emit(w, 'card', `Last Call: +${pts} pts`, { vid: v.id, cardId: c.id, pts });
        }
        // Resolved at run / shift end, never by goal.
        return;
      }
      default:
        if (PLAIN_DELIVERY_CARDS.has(c.type) || !KNOWN_CARD_TYPES.has(c.type)) {
          // Plain "deliver N" cards (and legacy pre-fare card types from old snapshots).
          c.progress += recs.length;
        }
        // clean / charge / crazy_stop / combo_king progress elsewhere.
        break;
    }
    if (c.status === 'active' && c.progress >= c.goal) {
      finishCard(w, c, v);
      changedAny = true;
    }
  });
  if (changedAny) {
    autoRedrawIfNeeded(w, v);
  }
}

export function cardsOnCrash(w: World, v: Vehicle): void {
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let lostAny = false;
  h.cards.forEach((c) => {
    if (c.status !== 'active') return;
    if (c.type === 'clean') {
      loseCard(w, c, v, 'You caused a crash.');
      lostAny = true;
    } else if (c.type === 'high_roller') {
      // The gamble: a crash costs an extra incident penalty and burns the card.
      addPts(v, -INCIDENT_PENALTY);
      loseCard(w, c, v, `Crash! High Roller burned (−${INCIDENT_PENALTY} pts).`);
      lostAny = true;
    } else if (c.title === RULE_CARD_TITLES.glassCannon) {
      loseCard(w, c, v, 'Crash shattered Glass Cannon.');
      lostAny = true;
    }
  });
  if (lostAny) {
    autoRedrawIfNeeded(w, v);
  }
}

/** Burn Glass Cannon when a swaying live stack drops a pallet onto the floor. */
export function cardsOnStackDrop(w: World, v: Vehicle): void {
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let lostAny = false;
  h.cards.forEach((c) => {
    if (c.status === 'active' && c.title === RULE_CARD_TITLES.glassCannon) {
      loseCard(w, c, v, 'Dropped pallet shattered Glass Cannon.');
      lostAny = true;
    }
  });
  if (lostAny) {
    autoRedrawIfNeeded(w, v);
  }
}

/** Battery restored on a Crazy Stop when Drift Capacitor is active or unlocked. */
export const DRIFT_CAPACITOR_BATTERY = 12;

/** Crazy Stop progress: a precision stop followed by a pick or drop. */
export function cardsOnPrecisionStop(w: World, v: Vehicle): void {
  if (hasRuleCard(w, v, RULE_CARD_TITLES.driftCapacitor, 'activeOrDone')) {
    v.battery = Math.min(100, v.battery + DRIFT_CAPACITOR_BATTERY);
    emit(
      w,
      'card',
      `Drift Capacitor: Crazy Stop restored +${DRIFT_CAPACITOR_BATTERY}% battery.`,
      { vid: v.id, battery: DRIFT_CAPACITOR_BATTERY },
    );
  }
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let completedAny = false;
  h.cards.forEach((c) => {
    if (c.status !== 'active' || c.type !== 'crazy_stop') return;
    c.progress++;
    if (c.progress >= c.goal) {
      finishCard(w, c, v);
      completedAny = true;
    }
  });
  if (completedAny) autoRedrawIfNeeded(w, v);
}

/** Resolve end-of-run gambles: Last Call is done if it paid out at least once. */
export function resolveRunEndCard(w: World, c: Card, v: Vehicle): boolean {
  if (c.type === 'rival_grudge' && c.rivalBase) {
    // Run / shift over: the grudge is decided on the counts so far.
    c.until = Math.min(c.until ?? w.t, w.t);
    return resolveRivalGrudge(w, c, v);
  }
  if (c.type !== 'last_call') return false;
  if (c.progress > 0) {
    c.status = 'done';
    c.completedAt = w.t;
    if (v.human) w.totals.cardsDone++;
    else w.totals.aiCardsDone++;
  } else {
    c.status = 'expired';
  }
  return true;
}

export function cardsOnComboMax(w: World, v: Vehicle): void {
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let completedAny = false;
  h.cards.forEach((c) => {
    if (c.status === 'active' && c.type === 'combo_king') {
      c.progress = c.goal;
      finishCard(w, c, v);
      completedAny = true;
    }
  });
  if (completedAny) {
    autoRedrawIfNeeded(w, v);
  }
}

/** Poacher progress: the driver reserved a P0 order (chooseOrder) before anyone else did. */
export function cardsOnReserveP0(w: World, v: Vehicle): void {
  const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
  if (!h) return;
  let completedAny = false;
  h.cards.forEach((c) => {
    if (c.status !== 'active' || c.type !== 'poacher') return;
    c.progress++;
    if (c.progress >= c.goal) {
      finishCard(w, c, v);
      completedAny = true;
    }
  });
  if (completedAny) autoRedrawIfNeeded(w, v);
}

/** Start a Rival Grudge window; voids the card when there is no AI rival. */
function startRivalGrudge(w: World, c: Card, v: Vehicle | undefined): boolean {
  if (!v) return false;
  const rivalId = v.rivalId && w.vehicles.some((x) => x.id === v.rivalId) ? v.rivalId : assignRival(w, v);
  const rival = rivalId ? w.vehicles.find((x) => x.id === rivalId) : undefined;
  if (!rival) return false;
  c.until = Math.round((w.t + runWindowMin(RIVAL_GRUDGE_MIN, v)) * 100) / 100;
  c.rivalBase = { rivalId: rival.id, self: v.deliveries, rival: rival.deliveries };
  return true;
}

/** Resolve a Rival Grudge whose window closed: win if you out-delivered the rival. */
function resolveRivalGrudge(w: World, c: Card, v: Vehicle | undefined): boolean {
  if (c.type !== 'rival_grudge' || c.until == null || w.t < c.until || !c.rivalBase) return false;
  const rival = w.vehicles.find((x) => x.id === c.rivalBase!.rivalId);
  const mine = v ? v.deliveries - c.rivalBase.self : 0;
  const theirs = rival ? rival.deliveries - c.rivalBase.rival : 0;
  if (v && mine > theirs) {
    c.progress = c.goal;
    finishCard(w, c, v);
  } else {
    c.status = 'lost';
    if (v) {
      const reason = rival?.lastDecision?.reason || rival?.lastBrainDecision?.reason || null;
      emit(
        w,
        'rival_taunt',
        `${c.rivalBase.rivalId} wins the grudge ${theirs}–${mine}${reason ? `: "${reason}"` : '.'}`,
        { vid: v.id, rival: c.rivalBase.rivalId, mine, theirs, cardId: c.id, reason },
      );
      loseCard(w, c, v, `${c.rivalBase.rivalId} out-delivered you ${theirs}–${mine}.`);
    }
  }
  return true;
}

export function cardsTick(w: World): void {
  Object.entries(w.cards).forEach(([player, h]) => {
    let lostAny = false;
    const owner = w.vehicles.find((x) => ownsHandKey(x, player));
    h.cards.forEach((c) => {
      if (c.status === 'active' && resolveRivalGrudge(w, c, owner)) {
        lostAny = true;
        return;
      }
      if (c.status !== 'active' || c.type !== 'route') return;
      // Fallback only: rival deliveries are handled (with a `poach` event) in deliver().
      // This catches pallets that vanished another way (shift reset, compaction).
      const left = w.orders.filter((o) => o.card === c.id).length;
      if (c.progress + left < c.goal) {
        c.status = 'lost';
        lostAny = true;
        emit(
          w,
          'card',
          `Contract lost: ${c.title}. Its pallets are no longer available.`,
        );
      }
    });
    if (lostAny) {
      const dv = w.vehicles.find(
        (v) => v.human && (v.controlledByClientId === player || v.driver === player),
      );
      autoRedrawIfNeeded(w, dv);
    }
  });
}

export function cardsResolveShift(w: World): void {
  Object.entries(w.cards).forEach(([player, h]) => {
    const dv = w.vehicles.find(
      (v) =>
        (v.human && (v.controlledByClientId === player || v.driver === player)) ||
        (!v.human && v.id === player),
    );
    const human = !!(dv && dv.human);
    // Blitz human drivers have personal 3-min timers isolated from global 480-min shift boundaries
    if (human && isTimedRun(dv?.runMode)) return;
    h.cards.forEach((c) => {
      if (c.status !== 'active') return;
      if (dv && resolveRunEndCard(w, c, dv)) return;
      if (c.type === 'clean' && dv) finishCard(w, c, dv);
      else if (c.type === 'charge' && dv && dv.battery >= 40) finishCard(w, c, dv);
      else {
        c.status = 'expired';
        if (human || !dv) emit(w, 'card', `Contract expired: ${c.title}.`);
      }
    });
    h.offer = null;
  });
  w.orders.forEach((o) => {
    if (!o.card) return;
    // Keep route card tags on orders belonging to active Blitz human drivers
    const belongsToBlitzHuman = Object.entries(w.cards).some(([player, h]) => {
      const dv = w.vehicles.find(
        (v) => v.human && (v.controlledByClientId === player || v.driver === player),
      );
      return isTimedRun(dv?.runMode) && h.cards.some((c) => c.id === o.card && c.status === 'active');
    });
    if (!belongsToBlitzHuman) o.card = null;
  });
  Object.keys(w.cards).forEach((p) => {
    const dv = w.vehicles.find(
      (v) => v.human && (v.controlledByClientId === p || v.driver === p),
    );
    if (dv && !isTimedRun(dv.runMode)) {
      dealCards(w, p);
    }
  });
}

export function sampleValue(w: World): void {
  let ai = 0;
  let best = 0;
  for (const v of w.vehicles) {
    const tot = valueTotal(v);
    const d = tot - v.lastTot;
    v.lastTot = tot;
    if (v.human) w.humanValue += d;
    else {
      v.aiValue += d;
      w.agentValue += d;
      ai++;
    }
  }
  w.vehicles.forEach((v) => {
    if (!v.human && v.aiValue > best) best = v.aiValue;
  });
  w.valueSeries.push({
    t: w.t,
    you: Math.round(w.humanValue),
    avg: Math.round(w.agentValue / Math.max(1, ai)),
    best: Math.round(best),
  });
  if (w.valueSeries.length > 300) w.valueSeries.shift();
}
