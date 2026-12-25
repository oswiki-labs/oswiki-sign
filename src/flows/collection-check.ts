import { sanitizeServerText, type CollectionInfo, type VerifiedCollection } from '../api.js';
import type { Config } from '../config.js';
import type { SupportedChainId } from '../constants.js';
import { chainLabel, shortHex } from '../format-card.js';
import { floorToWei, GuardError, type Ctx } from './common.js';

export const PRICE_OVER_FLOOR_FACTOR = 3n;

/** API names and slugs reach the card and the AI: no control or invisible chars, no quotes or angle brackets, slugs strictly shaped. */
export function cleanName(value: unknown): string {
  return sanitizeServerText(value, 80).replace(/["`<>]/g, '\'');
}

/**
 * With confirmation off nobody reviews the card, so a trade touches only a verified collection or one on OSWIKI_TRUSTED_COLLECTIONS, whichever argument named its contract.
 * `verifiedBeforeOutage`: the API gives no answer for the profile right now and this signer read the contract as verified before, so an OSWiki outage
 * does not stop trading in it. It never outweighs a status that was read, and a contract never read as verified is refused through an outage too.
 */
export function assertVerifiedOrTrusted(config: Config, chainId: SupportedChainId, collection: { address: string; name?: string | null; verified?: boolean | null; verifiedBeforeOutage?: boolean }): void {
  const address = collection.address.toLowerCase();
  const stillVerified = collection.verifiedBeforeOutage === true && (collection.verified === null || collection.verified === undefined);
  if (config.confirmMode !== 'off' || collection.verified === true || stillVerified || config.trustedCollections?.has(address) === true) return;
  throw new GuardError(`${cleanName(collection.name) || shortHex(address)} is not verified. If the user trusts it, they can add it with update_limits trustedCollections (approved in oswiki-sign's dialog). Contract ${address} on ${chainLabel(chainId)}${collection.verified === false ? '' : ', verified status unknown'}; with confirmation off oswiki-sign trades only verified or trusted collections. Nothing was signed or sent.`);
}

export function normalizeName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Levenshtein distance, giving up (returning max + 1) once it exceeds `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    previous = current;
  }
  return previous[b.length]!;
}

/** Short names get a tighter threshold so "Ape" does not match every three-letter name. */
export function findLookalike(name: string, address: string, verified: VerifiedCollection[]): VerifiedCollection | null {
  const wanted = normalizeName(name);
  if (wanted.length < 3) return null;
  const own = address.toLowerCase();
  for (const candidate of verified) {
    if (candidate.address === own) continue;
    const other = normalizeName(candidate.name);
    if (other.length < 3) continue;
    const max = Math.min(wanted.length, other.length) >= 5 ? 2 : 1;
    if (editDistance(wanted, other, max) <= max) return candidate;
  }
  return null;
}

export interface CollectionCheck {
  name: string;
  /** Short status for the card: "✓ verified", "not verified", ... */
  badge: string;
  /** Plain sentences for the user, shown as ⚠ lines. */
  warnings: string[];
  floorWei: bigint | null;
  /** null when the API does not say, or the profile could not be loaded. */
  verified: boolean | null;
}

/** Buy-side context for one collection: name, verified badge, floor, and copycat warnings. Never blocks. */
export async function checkBuyCollection(ctx: Ctx, chainId: SupportedChainId, contract: string, verifiedList: VerifiedCollection[] | null): Promise<CollectionCheck> {
  const info: CollectionInfo | null = await ctx.api.collection(chainId, contract).catch(() => null);
  if (!info) {
    return { name: contract, badge: 'profile unavailable', floorWei: null, verified: null, warnings: [`The collection profile could not be loaded, so its name, verified status and floor are unchecked. Make sure this is the contract you mean: ${contract}`] };
  }
  const name = info.name || contract;
  const floorWei = floorToWei(info.floorPrice);
  const badge = info.verified === true ? '✓ verified' : info.verified === false ? 'NOT verified' : 'verified status unknown';
  const warnings: string[] = [];
  if (info.verified !== true) warnings.push(`${name} is not a verified collection. Make sure this is the contract you mean: ${contract}`);
  if (info.verified !== true && info.name) {
    const lookalike = verifiedList ? findLookalike(info.name, contract, verifiedList) : null;
    if (lookalike) warnings.push(`"${name}" looks like the verified collection "${lookalike.name}" (${lookalike.address}), but this is a different contract (${contract}). It may be a copycat.`);
    if (!verifiedList) warnings.push('The verified collection list could not be loaded, so copycat names were not checked.');
  }
  return { name, badge, warnings, floorWei, verified: info.verified ?? null };
}
