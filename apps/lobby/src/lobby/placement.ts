import {
  BASE_SITE_IDS,
  PHASES,
  type Phase,
  type RunMode,
  type SiteId,
} from '@warehouse/protocol';
import {
  ALL_POOL_SITE_IDS,
  FREE_RANGE_HARD_CAP,
  FREE_RANGE_SOFT_CAP,
  HEARTBEAT_STALE_MS,
  MAX_DRIVERS_PER_SITE,
  OVERFLOW_POOL_SITE_IDS,
  type LobbyStore,
  type QueueEntry,
  type SitePhaseInput,
  type StoredSiteDoc,
} from './constants.js';
import { httpUrlToWsUrl, parseSiteUrlsMap, resolveSiteHttpBaseUrl } from './wsProxy.js';
import {
  applyReservedSeats,
  effectiveDriversForSite,
  InMemoryLobbyStore,
  type QueueCoordinator,
} from './queueStore.js';

export interface PlacementResult {
  siteId: SiteId;
  wsUrl: string;
  role: 'driver' | 'spectator';
  wokeBreakSite: boolean;
}

export function isBreakSite(site: StoredSiteDoc): boolean {
  return site.phase === 'on_break' || site.phase === 'break' || site.state === 'break';
}

export function normalizePhase(phase?: SitePhaseInput): Phase {
  if (!phase) return 'running';
  if (phase === 'on_break') return 'break';
  if ((PHASES as readonly string[]).includes(phase)) return phase as Phase;
  return 'running';
}

export function isFreshLiveSite(site: StoredSiteDoc, nowMs: number): boolean {
  if (site.state === 'offline') return false;
  if (isBreakSite(site)) return false;
  return nowMs - site.updatedAt <= HEARTBEAT_STALE_MS;
}

export function isWakingCandidateBreakSite(site: StoredSiteDoc, nowMs: number): boolean {
  if (!isBreakSite(site)) return false;
  return nowMs - site.updatedAt <= HEARTBEAT_STALE_MS * 4 || site.updatedAt > 0;
}

export function defaultWsUrlForSite(siteId: SiteId, siteDoc?: StoredSiteDoc): string {
  if (siteDoc?.wsUrl && !siteDoc.wsUrl.includes('localhost')) return siteDoc.wsUrl;
  const configuredUrls = parseSiteUrlsMap();
  const fromUrlsJson = resolveSiteHttpBaseUrl(siteId, configuredUrls);
  if (fromUrlsJson) return httpUrlToWsUrl(fromUrlsJson);
  if (siteDoc?.wsUrl) return siteDoc.wsUrl;
  const envKey = `SITE_WS_URL_${siteId.replace('-', '_').toUpperCase()}`;
  const fromEnv = process.env[envKey];
  if (fromEnv) return fromEnv;
  const basePattern = process.env.SITE_WS_URL_TEMPLATE;
  if (basePattern) return basePattern.replace('{siteId}', siteId);
  return `ws://localhost:8080/ws?site=${siteId}`;
}

export function orderedPoolSiteIds(sites: StoredSiteDoc[], maxWarehouses?: number): SiteId[] {
  const limit = maxWarehouses ?? ALL_POOL_SITE_IDS.length;
  const pool = ALL_POOL_SITE_IDS.slice(0, limit);
  const seen = new Set<SiteId>(pool);
  const result: SiteId[] = [...pool];
  for (const s of sites) {
    if (!seen.has(s.id) && (maxWarehouses === undefined || result.length < maxWarehouses)) {
      seen.add(s.id);
      result.push(s.id);
    }
  }
  return result;
}

export function countActiveLiveSites(sites: StoredSiteDoc[], nowMs: number): number {
  let count = 0;
  for (const s of sites) {
    if (isFreshLiveSite(s, nowMs)) {
      count += 1;
    }
  }
  return Math.max(1, count);
}

/**
 * Selects a site for explicit `spectateOnly` joins without entering the driver queue.
 */
export function selectSpectateSite(
  sites: StoredSiteDoc[],
  preferredSite: SiteId | undefined,
  nowMs: number,
  maxWarehouses?: number,
): PlacementResult | null {
  const candidateIds = orderedPoolSiteIds(sites, maxWarehouses);
  const byId = new Map<SiteId, StoredSiteDoc>();
  for (const s of sites) {
    byId.set(s.id, s);
  }
  let chosenSiteId: SiteId | undefined;
  if (preferredSite && candidateIds.includes(preferredSite)) {
    const pref = byId.get(preferredSite);
    if (pref && isFreshLiveSite(pref, nowMs)) {
      chosenSiteId = pref.id;
    }
  }
  if (!chosenSiteId) {
    const liveSites = candidateIds
      .map((id) => byId.get(id))
      .filter((s): s is StoredSiteDoc => s !== undefined && isFreshLiveSite(s, nowMs))
      .sort((a, b) => b.drivers - a.drivers);
    chosenSiteId = liveSites[0]?.id ?? (sites.length === 0 ? (preferredSite ?? 'den-1') : undefined);
  }
  if (!chosenSiteId) return null;
  return {
    siteId: chosenSiteId,
    wsUrl: defaultWsUrlForSite(chosenSiteId, byId.get(chosenSiteId)),
    role: 'spectator',
    wokeBreakSite: false,
  };
}

/**
 * Mode-aware 4-step shard placement algorithm:
 * - For Free Range (`mode === 'freerange'`), soft cap is `FREE_RANGE_SOFT_CAP` (26) and hard cap is `FREE_RANGE_HARD_CAP` (30).
 *   When a shard reaches >= 26 drivers, new Free Range joins route to the warmest shard with < 26 drivers (or wake a break site)
 *   so 4–6 slots remain reserved for 5-Minute Blitz drop-ins.
 * - For 5-Minute Blitz (`mode === 'blitz'` or default), auto-placement prefers shards < 30 drivers (`FREE_RANGE_HARD_CAP`)
 *   and allows up to `MAX_DRIVERS_PER_SITE` (32).
 */
export async function selectSiteForJoin(
  sites: StoredSiteDoc[],
  preferredSite: SiteId | undefined,
  nowMs: number,
  onWakeSite?: (siteId: SiteId) => Promise<void>,
  mode?: RunMode,
  maxWarehouses?: number,
  pinnedSiteId?: SiteId,
): Promise<PlacementResult | null> {
  if (sites.length === 0) {
    const defaultSite: SiteId = pinnedSiteId ?? preferredSite ?? 'den-1';
    return {
      siteId: defaultSite,
      wsUrl: defaultWsUrlForSite(defaultSite),
      role: 'driver',
      wokeBreakSite: false,
    };
  }

  const candidateIds = orderedPoolSiteIds(sites, maxWarehouses);
  const byId = new Map<SiteId, StoredSiteDoc>();
  for (const s of sites) {
    byId.set(s.id, s);
  }

  // Room-affinity pinning (`?room=XXXX`): always route friends to the exact shard hosting the Heat room.
  if (pinnedSiteId) {
    const pinned = byId.get(pinnedSiteId);
    if (!pinned) {
      return {
        siteId: pinnedSiteId,
        wsUrl: defaultWsUrlForSite(pinnedSiteId),
        role: 'driver',
        wokeBreakSite: false,
      };
    }
    if (isFreshLiveSite(pinned, nowMs)) {
      return {
        siteId: pinned.id,
        wsUrl: defaultWsUrlForSite(pinned.id, pinned),
        role: pinned.drivers < MAX_DRIVERS_PER_SITE ? 'driver' : 'spectator',
        wokeBreakSite: false,
      };
    }
    if (isWakingCandidateBreakSite(pinned, nowMs)) {
      if (onWakeSite) {
        await onWakeSite(pinned.id);
      }
      return {
        siteId: pinned.id,
        wsUrl: defaultWsUrlForSite(pinned.id, pinned),
        role: pinned.drivers < MAX_DRIVERS_PER_SITE ? 'driver' : 'spectator',
        wokeBreakSite: true,
      };
    }
    // Pinned shard is offline: still honor affinity if explicitly requested rather than splitting the room.
    return {
      siteId: pinned.id,
      wsUrl: defaultWsUrlForSite(pinned.id, pinned),
      role: 'spectator',
      wokeBreakSite: false,
    };
  }

  const isFreeRange = mode === 'freerange';
  const softCap = isFreeRange ? FREE_RANGE_SOFT_CAP : FREE_RANGE_HARD_CAP;
  const hardCap = isFreeRange ? FREE_RANGE_HARD_CAP : MAX_DRIVERS_PER_SITE;
  const preferredCap = isFreeRange ? FREE_RANGE_SOFT_CAP : MAX_DRIVERS_PER_SITE;

  // Step 1: preferredSite if live and drivers < preferredCap
  if (preferredSite && candidateIds.includes(preferredSite)) {
    const pref = byId.get(preferredSite);
    if (pref && isFreshLiveSite(pref, nowMs) && pref.drivers < preferredCap) {
      return {
        siteId: pref.id,
        wsUrl: defaultWsUrlForSite(pref.id, pref),
        role: 'driver',
        wokeBreakSite: false,
      };
    }
  }

  // Step 2: Live site with the MOST active human drivers below softCap (0 < drivers < softCap)
  const populatedLiveOpen: StoredSiteDoc[] = [];
  for (const id of candidateIds) {
    const s = byId.get(id);
    if (s && isFreshLiveSite(s, nowMs) && s.drivers > 0 && s.drivers < softCap) {
      populatedLiveOpen.push(s);
    }
  }
  if (populatedLiveOpen.length > 0) {
    populatedLiveOpen.sort((a, b) => {
      if (b.drivers !== a.drivers) return b.drivers - a.drivers;
      return candidateIds.indexOf(a.id) - candidateIds.indexOf(b.id);
    });
    const chosen = populatedLiveOpen[0];
    return {
      siteId: chosen.id,
      wsUrl: defaultWsUrlForSite(chosen.id, chosen),
      role: 'driver',
      wokeBreakSite: false,
    };
  }

  // Step 3a: First empty live site (drivers === 0) in pool order
  for (const id of candidateIds) {
    const s = byId.get(id);
    if (s && isFreshLiveSite(s, nowMs) && s.drivers === 0) {
      return {
        siteId: s.id,
        wsUrl: defaultWsUrlForSite(s.id, s),
        role: 'driver',
        wokeBreakSite: false,
      };
    }
  }

  // Step 3b: Wake a sleeping / break site if needed
  const breakOrder: SiteId[] =
    preferredSite && candidateIds.includes(preferredSite)
      ? [preferredSite, ...candidateIds.filter((id) => id !== preferredSite)]
      : [...candidateIds];
  for (const id of breakOrder) {
    const s = byId.get(id);
    if (s && isWakingCandidateBreakSite(s, nowMs) && s.drivers < softCap) {
      if (onWakeSite) {
        await onWakeSite(s.id);
      }
      return {
        siteId: s.id,
        wsUrl: defaultWsUrlForSite(s.id, s),
        role: 'driver',
        wokeBreakSite: true,
      };
    }
  }

  // Step 3c: Fallback to any live site below hardCap if all sites are >= softCap and no break site could be woken
  if (preferredSite && candidateIds.includes(preferredSite)) {
    const pref = byId.get(preferredSite);
    if (pref && isFreshLiveSite(pref, nowMs) && pref.drivers < hardCap) {
      return {
        siteId: pref.id,
        wsUrl: defaultWsUrlForSite(pref.id, pref),
        role: 'driver',
        wokeBreakSite: false,
      };
    }
  }
  const hardCapLiveOpen: StoredSiteDoc[] = [];
  for (const id of candidateIds) {
    const s = byId.get(id);
    if (s && isFreshLiveSite(s, nowMs) && s.drivers < hardCap) {
      hardCapLiveOpen.push(s);
    }
  }
  if (hardCapLiveOpen.length > 0) {
    hardCapLiveOpen.sort((a, b) => {
      if (b.drivers !== a.drivers) return b.drivers - a.drivers;
      return candidateIds.indexOf(a.id) - candidateIds.indexOf(b.id);
    });
    const chosen = hardCapLiveOpen[0];
    return {
      siteId: chosen.id,
      wsUrl: defaultWsUrlForSite(chosen.id, chosen),
      role: 'driver',
      wokeBreakSite: false,
    };
  }

  // Step 4: Spectator on preferredSite (if live) or fullest live site when all live sites are at cap
  if (preferredSite && candidateIds.includes(preferredSite)) {
    const pref = byId.get(preferredSite);
    if (pref && isFreshLiveSite(pref, nowMs)) {
      return {
        siteId: pref.id,
        wsUrl: defaultWsUrlForSite(pref.id, pref),
        role: 'spectator',
        wokeBreakSite: false,
      };
    }
  }

  const allLive: StoredSiteDoc[] = [];
  for (const id of candidateIds) {
    const s = byId.get(id);
    if (s && isFreshLiveSite(s, nowMs)) {
      allLive.push(s);
    }
  }
  if (allLive.length > 0) {
    allLive.sort((a, b) => {
      if (b.drivers !== a.drivers) return b.drivers - a.drivers;
      return candidateIds.indexOf(a.id) - candidateIds.indexOf(b.id);
    });
    const fullest = allLive[0];
    return {
      siteId: fullest.id,
      wsUrl: defaultWsUrlForSite(fullest.id, fullest),
      role: 'spectator',
      wokeBreakSite: false,
    };
  }

  return null;
}

export interface ShardScalerOptions {
  store: LobbyStore;
  queue: QueueCoordinator;
  recordInternalSiteUrls: (sites: StoredSiteDoc[]) => void;
  maxWarehouses: number;
  queueScaleThreshold: number;
  seatClaimLeaseMs: number;
  overflowIdleCooldownMs: number;
}

export interface ShardScaler {
  allocateAvailableSeats(nowMs: number): Promise<QueueEntry[]>;
  maybeScaleWarehouses(nowMs: number): Promise<void>;
}

/**
 * Coordinates FIFO seat lease allocation and overflow warehouse wake/cooldown scaling.
 */
export function createShardScaler(opts: ShardScalerOptions): ShardScaler {
  const {
    store,
    queue,
    recordInternalSiteUrls,
    maxWarehouses,
    queueScaleThreshold,
    seatClaimLeaseMs,
    overflowIdleCooldownMs,
  } = opts;

  const emptyOverflowSince = new Map<SiteId, number>();

  async function selectOpenSeatForQueuedPlayer(
    sites: StoredSiteDoc[],
    entries: QueueEntry[],
    entry: QueueEntry,
    nowMs: number,
  ): Promise<SiteId | null> {
    const effectiveSites = applyReservedSeats(sites, entries, nowMs);
    const placed = await selectSiteForJoin(
      effectiveSites,
      entry.preferredSite,
      nowMs,
      store.wakeSite ? (siteId) => store.wakeSite!(siteId, nowMs) : undefined,
      entry.mode,
      maxWarehouses,
    );
    if (placed && placed.role === 'driver') {
      return placed.siteId;
    }
    return null;
  }

  async function allocateAvailableSeats(nowMs: number): Promise<QueueEntry[]> {
    // One transaction per allocation pass: the queue snapshot (and therefore the reserved-seat
    // counts) and the `ready` leases written from it commit atomically across lobby instances.
    return queue.queueTxn(async (tx) => {
      let sites = await store.getSites();
      recordInternalSiteUrls(sites);
      const entries = tx.entries;
      const queued = entries
        .filter((e) => e.state === 'queued')
        .sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.clientId.localeCompare(b.clientId));

      for (const entry of queued) {
        const assignedSiteId = await selectOpenSeatForQueuedPlayer(sites, entries, entry, nowMs);
        if (!assignedSiteId) {
          break;
        }
        entry.state = 'ready';
        entry.assignedSiteId = assignedSiteId;
        entry.leaseExpiresAt = nowMs + seatClaimLeaseMs;
        entry.lastPolledAt = nowMs;
        tx.set(entry);
        sites = await store.getSites();
        recordInternalSiteUrls(sites);
      }

      return entries;
    });
  }

  async function maybeScaleWarehouses(nowMs: number): Promise<void> {
    await allocateAvailableSeats(nowMs);
    let sites = await store.getSites();
    recordInternalSiteUrls(sites);
    let entries = await queue.getQueueEntries();

    const maxAllowedOverflow = OVERFLOW_POOL_SITE_IDS.slice(
      0,
      Math.max(0, maxWarehouses - BASE_SITE_IDS.length),
    );

    // Scale down idle overflow shards that have remained at 0 effective drivers past cooldown
    for (const site of sites) {
      if (!OVERFLOW_POOL_SITE_IDS.includes(site.id)) continue;
      if (isFreshLiveSite(site, nowMs)) {
        const eff = effectiveDriversForSite(site, entries, nowMs);
        if (eff === 0) {
          const since = emptyOverflowSince.get(site.id) ?? nowMs;
          emptyOverflowSince.set(site.id, since);
          if (nowMs - since >= overflowIdleCooldownMs && store instanceof InMemoryLobbyStore) {
            store.setSite({
              ...site,
              state: 'offline',
              drivers: 0,
              spectators: 0,
              updatedAt: 0,
            });
            emptyOverflowSince.delete(site.id);
          }
        } else {
          emptyOverflowSince.delete(site.id);
        }
      } else {
        emptyOverflowSince.delete(site.id);
      }
    }

    // Scale up overflow shards when queued players >= queueScaleThreshold and all current warehouses are full
    while (true) {
      const queuedCount = entries.filter((e) => e.state === 'queued').length;
      if (queuedCount < queueScaleThreshold) {
        break;
      }

      const byId = new Map<SiteId, StoredSiteDoc>();
      for (const s of sites) {
        byId.set(s.id, s);
      }

      const activeWarehouseCount = ALL_POOL_SITE_IDS.filter((id) => {
        const s = byId.get(id);
        return s !== undefined && isFreshLiveSite(s, nowMs);
      }).length;

      if (activeWarehouseCount >= maxWarehouses) {
        break;
      }

      const nextOverflowId = maxAllowedOverflow.find((id) => {
        const s = byId.get(id);
        return !s || !isFreshLiveSite(s, nowMs);
      });

      if (!nextOverflowId || !store.wakeSite) {
        break;
      }

      await store.wakeSite(nextOverflowId, nowMs);
      emptyOverflowSince.set(nextOverflowId, nowMs);
      entries = await allocateAvailableSeats(nowMs);
      sites = await store.getSites();
      recordInternalSiteUrls(sites);
    }
  }

  return { allocateAvailableSeats, maybeScaleWarehouses };
}
