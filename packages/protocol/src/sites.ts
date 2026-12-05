import { z } from 'zod';
import type { BaseSiteId } from './constants.js';

export function getOverflowSiteIds(maxPerRegion = 6): string[] {
  const baseNums: Record<'den' | 'slc' | 'phx' | 'abq', number> = {
    den: 1,
    slc: 2,
    phx: 3,
    abq: 4,
  };
  const result: string[] = [];
  for (const prefix of ['den', 'slc', 'phx', 'abq'] as const) {
    const start = baseNums[prefix] + 1;
    for (let n = start; n <= maxPerRegion; n++) {
      result.push(`${prefix}-${n}`);
    }
  }
  return result;
}

export const SiteIdSchema = z
  .string()
  .regex(/^(den|slc|phx|abq)-[1-9]\d*$/, 'Invalid regional site ID');
export type SiteId = z.infer<typeof SiteIdSchema>;

export function getRegionPrefix(siteId: string): 'den' | 'slc' | 'phx' | 'abq' {
  const prefix = siteId.split('-')[0]?.toLowerCase();
  if (prefix === 'den' || prefix === 'slc' || prefix === 'phx' || prefix === 'abq') {
    return prefix;
  }
  return 'den';
}

export function getCanonicalBaseSiteId(siteId: string): BaseSiteId {
  const prefix = getRegionPrefix(siteId);
  switch (prefix) {
    case 'slc':
      return 'slc-2';
    case 'phx':
      return 'phx-3';
    case 'abq':
      return 'abq-4';
    case 'den':
    default:
      return 'den-1';
  }
}

export function isValidSiteId(id: string): id is SiteId {
  return SiteIdSchema.safeParse(id).success;
}

// ============================================================================
// Site <-> Site Transfer Schema (Pub/Sub site-transfers)
// ============================================================================

export const TransferSchema = z.object({
  id: z.string().min(1),
  fromSite: SiteIdSchema,
  toSite: SiteIdSchema,
  orderRef: z.string().min(1),
  sku: z.string().optional(),
  value: z.number().positive(),
  shippedAt: z.number().int().nonnegative(),
  carrier: z.string().min(1),
});
export type Transfer = z.infer<typeof TransferSchema>;
