import type { Address, Hex } from 'viem';

import { encodeMatchAdvancedOrders } from '../abi.js';
import { OPENSEA_CONDUIT_ADDRESS, OPENSEA_CONDUIT_KEY, SEAPORT_ADDRESS, WRAPPED_NATIVE } from '../constants.js';
import { assertOswikiPair, OfferGuardError } from './offer.js';
import { OPENSEA_SIGNED_ZONE } from './opensea.js';
import {
  assertDistinctFills,
  buildMatchCall,
  checkMatchCall,
  isOpenSeaAcceptStale,
  OpenSeaOfferGuardError,
  parseOrder,
  type MatchCall,
  type MatchPair,
  type OpenSeaMatchCallData,
  type OpenSeaOfferKind,
} from './opensea-offer.js';
import { SEAPORT_ITEM_TYPE } from './order.js';

/** The backend's batch cap (OfferSellBatch::MAX_BATCH). */
export const SELL_BATCH_MAX_FILLS = 20;

export class SellBatchGuardError extends Error {
  constructor(readonly reason: string) {
    super(`Sale into offers rejected: ${reason}. Nothing was sent.`);
    this.name = 'SellBatchGuardError';
  }
}

export type SellBatchBook = 'oswiki' | 'opensea';

/** OSWiki fills carry the fee and the royalty; OpenSea fills lump every fee and royalty into otherFeesWei. */
export interface SellBatchAmounts {
  offerWei?: unknown;
  oswikiFeeWei?: unknown;
  royaltyWei?: unknown;
  otherFeesWei?: unknown;
  sellerNetWei?: unknown;
}

/** One signed offer plus the unsigned seller order; resolvers and fulfillments are pair-local (0 = offer, 1 = seller order). */
export interface SellBatchFill {
  tokenId?: unknown;
  book?: unknown;
  bidId?: unknown;
  kind?: unknown;
  maker?: unknown;
  orderHash?: unknown;
  counter?: unknown;
  advancedOrder?: unknown;
  mirrorOrder?: unknown;
  criteriaResolvers?: unknown;
  fulfillments?: unknown;
  amounts?: SellBatchAmounts | null;
  expiresAt?: unknown;
}

/** POST /v1/bids/sell-batch-data as the API answers it; nothing in it is trusted before assertSellBatch. */
export interface SellBatchData {
  method?: unknown;
  to?: unknown;
  value?: unknown;
  recipient?: unknown;
  fulfillerConduitKey?: unknown;
  currency?: { address?: unknown; decimals?: unknown } | null;
  approvals?: { nft?: { token?: unknown; operator?: unknown } | null } | null;
  fills?: unknown;
  skipped?: unknown;
  unmatched?: unknown;
  openSeaChecked?: unknown;
  amounts?: SellBatchAmounts | null;
  expiresAt?: unknown;
  match?: OpenSeaMatchCallData | null;
}

export interface SellBatchExpectation {
  chainId: number;
  seller: string;
  contract: string;
  /** The token ids the quote was requested for. */
  tokenIds: string[];
  /** Live Seaport counter of every OSWiki bid maker (lowercased address), read by the caller: see sellBatchCounterMakers. */
  counters: Readonly<Record<string, bigint>>;
  nowSeconds: number;
}

export interface SellFillAmounts {
  offerWei: bigint;
  oswikiFeeWei: bigint;
  royaltyWei: bigint;
  /** OpenSea fills: every fee and royalty of the offer, lumped. */
  otherFeesWei: bigint;
  sellerNetWei: bigint;
}

export interface GuardedSellFill extends MatchPair {
  tokenId: bigint;
  book: SellBatchBook;
  kind: OpenSeaOfferKind;
  bidId: string;
  orderHash: Hex;
  maker: Address;
  amounts: SellFillAmounts;
  expiresAt: number;
}

/** The arguments of encodeMatchAdvancedOrders. */
export interface SellBatchCall extends MatchCall {
  recipient: Address;
}

export interface GuardedSellBatch {
  fills: GuardedSellFill[];
  seller: Address;
  contract: Address;
  currency: Address;
  /** The only approval the seller needs: setApprovalForAll(operator) on the collection. */
  operator: Address;
  amounts: SellFillAmounts;
  /** Earliest moment an offer, a seller order or a zone authorization runs out. */
  expiresAt: number;
  call: SellBatchCall;
}

export interface SellBatchShown {
  tokenId: string;
  bidId: string;
  sellerNetWei: bigint;
}

const UINT_RE = /^(0|[1-9][0-9]{0,77})$/;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const AMOUNT_FIELDS = ['offerWei', 'oswikiFeeWei', 'royaltyWei', 'otherFeesWei', 'sellerNetWei'] as const;

const fail = (reason: string): never => {
  throw new SellBatchGuardError(reason);
};

const lower = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

function address(value: unknown, field: string): Address {
  const v = lower(value);
  if (!ADDRESS_RE.test(v)) fail(`${field} is not an address`);
  return v as Address;
}

function wei(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !UINT_RE.test(value)) return fail(`${field} is not a uint`);
  return BigInt(value);
}

function readAmounts(raw: SellBatchAmounts | null | undefined, field: string): SellFillAmounts {
  return {
    offerWei: wei(raw?.offerWei, `${field}.offerWei`),
    oswikiFeeWei: wei(raw?.oswikiFeeWei, `${field}.oswikiFeeWei`),
    royaltyWei: wei(raw?.royaltyWei, `${field}.royaltyWei`),
    otherFeesWei: wei(raw?.otherFeesWei, `${field}.otherFeesWei`),
    sellerNetWei: wei(raw?.sellerNetWei, `${field}.sellerNetWei`),
  };
}

interface FillContext {
  chainId: number;
  seller: Address;
  contract: Address;
  currency: Address;
  tokens: Record<string, number>;
  counters: Readonly<Record<string, bigint>>;
  now: number;
}

function guardFill(raw: SellBatchFill, tokenId: string, ctx: FillContext): GuardedSellFill {
  const maker = address(raw.maker, 'maker');
  const quoted = readAmounts(raw.amounts, 'amounts');
  const given = raw.amounts ?? {};

  let fill: GuardedSellFill;
  if (raw.book === 'oswiki') {
    if (raw.kind !== 'item' && raw.kind !== 'collection') return fail('offer kind');
    if (quoted.otherFeesWei !== 0n) fail('amounts');
    const counter = ctx.counters[maker];
    if (typeof counter !== 'bigint') return fail('live counter missing');
    const pair = assertOswikiPair(
      {
        bidId: raw.bidId,
        kind: raw.kind,
        advancedOrder: raw.advancedOrder,
        mirrorOrder: raw.mirrorOrder,
        criteriaResolvers: raw.criteriaResolvers,
        fulfillments: raw.fulfillments,
        amounts: { offerWei: given.offerWei, feeWei: given.oswikiFeeWei, royaltyWei: given.royaltyWei, sellerNetWei: given.sellerNetWei },
      },
      { chainId: ctx.chainId, maker, fulfiller: ctx.seller, contract: ctx.contract, tokenId, counter, nowSeconds: ctx.now },
    );
    if (pair.mirror.parameters.offer[0]?.itemType !== SEAPORT_ITEM_TYPE.ERC721) fail('ERC-721 only');
    if (lower(raw.orderHash) !== pair.orderHash || wei(raw.counter, 'counter') !== counter) fail('order hash');
    fill = {
      tokenId: pair.tokenId,
      book: 'oswiki',
      kind: pair.kind,
      bidId: pair.bidId,
      orderHash: pair.orderHash,
      maker: pair.maker,
      order: pair.order,
      mirror: pair.mirror,
      resolvers: pair.resolvers,
      fulfillments: pair.fulfillments,
      amounts: { offerWei: pair.amounts.offerWei, oswikiFeeWei: pair.amounts.feeWei, royaltyWei: pair.amounts.royaltyWei, otherFeesWei: 0n, sellerNetWei: pair.amounts.sellerNetWei },
      expiresAt: pair.expiresAt,
    };
  } else if (raw.book === 'opensea') {
    if (raw.kind !== 'item' && raw.kind !== 'collection' && raw.kind !== 'criteria') return fail('offer kind');
    if (quoted.oswikiFeeWei !== 0n || quoted.royaltyWei !== 0n) fail('amounts');
    const order = parseOrder(
      {
        bidId: raw.bidId,
        orderHash: raw.orderHash,
        kind: raw.kind,
        tokenId,
        quantity: 1,
        erc1155: false,
        maker,
        counter: raw.counter,
        advancedOrder: raw.advancedOrder,
        criteriaResolvers: raw.criteriaResolvers,
        fulfillerConduitKey: OPENSEA_CONDUIT_KEY,
        mirrorOrder: raw.mirrorOrder,
        fulfillments: raw.fulfillments,
        amounts: { offerWei: given.offerWei, feeWei: given.otherFeesWei, sellerNetWei: given.sellerNetWei },
        expiresAt: raw.expiresAt,
      },
      { chainId: ctx.chainId, seller: ctx.seller, contract: ctx.contract, tokens: ctx.tokens },
      ctx.seller,
      ctx.currency,
      ctx.now,
    );
    if (order.maker !== maker) fail('maker');
    const { orderType, zone } = order.order.parameters;
    if (orderType > 3) fail('contract order');
    if (orderType >= 2 && zone !== OPENSEA_SIGNED_ZONE) fail('zone');
    fill = {
      tokenId: order.tokenId,
      book: 'opensea',
      kind: order.kind,
      bidId: order.bidId,
      orderHash: order.orderHash,
      maker: order.maker,
      order: order.order,
      mirror: order.mirror,
      resolvers: order.resolvers,
      fulfillments: order.fulfillments,
      amounts: { offerWei: order.offerWei, oswikiFeeWei: 0n, royaltyWei: 0n, otherFeesWei: order.feeWei, sellerNetWei: order.sellerNetWei },
      expiresAt: order.expiresAt,
    };
  } else {
    return fail('unknown book');
  }

  if (raw.expiresAt !== fill.expiresAt || fill.expiresAt <= ctx.now) fail('expiry');
  return fill;
}

/** Offers in the order of the fills, then their seller orders: pair i is orders[i] + orders[n + i]. */
export function buildSellBatchCall(fills: MatchPair[], seller: Address): SellBatchCall {
  return { ...buildMatchCall(fills), recipient: seller };
}

function reasonOf(err: unknown, fallback: string): string {
  if (err instanceof SellBatchGuardError || err instanceof OfferGuardError || err instanceof OpenSeaOfferGuardError) return err.reason;
  return err instanceof Error ? err.message : fallback;
}

function guardSellBatch(data: SellBatchData, expected: SellBatchExpectation): GuardedSellBatch {
  const now = expected.nowSeconds;
  const seller = address(expected.seller, 'seller');
  const contract = address(expected.contract, 'contract');
  const currency = WRAPPED_NATIVE[expected.chainId] ?? fail('unsupported chain');

  if (lower(data.to) !== SEAPORT_ADDRESS) fail('call target');
  if (data.value !== '0') fail('value');
  if (data.method !== 'matchAdvancedOrders') fail('method');
  if (lower(data.recipient) !== seller) fail('recipient');
  if (lower(data.currency?.address) !== currency || data.currency?.decimals !== 18) fail('currency');
  if (lower(data.fulfillerConduitKey) !== OPENSEA_CONDUIT_KEY) fail('conduit');
  if (lower(data.approvals?.nft?.token) !== contract || lower(data.approvals?.nft?.operator) !== OPENSEA_CONDUIT_ADDRESS) fail('approvals');

  const rawFills: unknown[] = Array.isArray(data.fills) ? data.fills : [];
  if (rawFills.length === 0 || rawFills.length > SELL_BATCH_MAX_FILLS) fail('fill count');
  const tokenIds: unknown[] = Array.isArray(expected.tokenIds) ? expected.tokenIds : [];
  const requested = new Set(tokenIds);
  if (requested.size === 0 || requested.size > SELL_BATCH_MAX_FILLS || requested.size !== tokenIds.length
    || tokenIds.some(id => typeof id !== 'string' || !UINT_RE.test(id))) fail('request');

  const ctx: FillContext = {
    chainId: expected.chainId,
    seller,
    contract,
    currency,
    tokens: Object.fromEntries(expected.tokenIds.map(id => [id, 1])),
    counters: expected.counters ?? {},
    now,
  };
  const fills = rawFills.map((entry) => {
    const raw = (entry ?? {}) as SellBatchFill;
    const tokenId = typeof raw.tokenId === 'string' ? raw.tokenId : '';
    if (!requested.has(tokenId)) fail('token was not requested');
    try {
      return guardFill(raw, tokenId, ctx);
    } catch (err) {
      throw new SellBatchGuardError(`token ${tokenId}: ${reasonOf(err, 'malformed fill')}`);
    }
  });
  assertDistinctFills(fills);

  const call = buildSellBatchCall(fills, seller);
  const { recipient, ...match } = call;
  // checkMatchCall compares JSON text, so OSWiki orders (parseOrderParameters) must keep the key order of opensea-offer's parser.
  checkMatchCall(data.match, match, recipient);

  const amounts: SellFillAmounts = { offerWei: 0n, oswikiFeeWei: 0n, royaltyWei: 0n, otherFeesWei: 0n, sellerNetWei: 0n };
  for (const fill of fills) {
    for (const field of AMOUNT_FIELDS) amounts[field] += fill.amounts[field];
  }
  const quoted = readAmounts(data.amounts, 'amounts');
  if (AMOUNT_FIELDS.some(field => quoted[field] !== amounts[field])) fail('totals');

  const expiresAt = Math.min(...fills.map(fill => fill.expiresAt));
  if (data.expiresAt !== expiresAt) fail('expiry');

  return { fills, seller, contract, currency, operator: OPENSEA_CONDUIT_ADDRESS, amounts, expiresAt, call };
}

/**
 * Re-checks a mixed sell batch before anything is simulated or sent and throws SellBatchGuardError on any doubt.
 * Only the returned call, built here from the guarded pairs, may be encoded and sent.
 */
export function assertSellBatch(data: SellBatchData, expected: SellBatchExpectation): GuardedSellBatch {
  try {
    if (!data || typeof data !== 'object') fail('malformed data');
    return guardSellBatch(data, expected);
  } catch (err) {
    if (err instanceof SellBatchGuardError) throw err;
    throw new SellBatchGuardError(reasonOf(err, 'malformed data'));
  }
}

/** Local calldata of a guarded batch (OSWiki domain tag appended); the API's match call is only compared, never sent. */
export function encodeSellBatch(guarded: Pick<GuardedSellBatch, 'call'>): Hex {
  const { orders, criteriaResolvers, fulfillments, recipient } = guarded.call;
  return encodeMatchAdvancedOrders(orders, criteriaResolvers, fulfillments, recipient);
}

/** The OSWiki bid makers whose live Seaport counter assertSellBatch needs, lowercased. */
export function sellBatchCounterMakers(data: Pick<SellBatchData, 'fills'>): Address[] {
  const makers = new Set<Address>();
  for (const entry of Array.isArray(data?.fills) ? data.fills as unknown[] : []) {
    const fill = entry as SellBatchFill | null | undefined;
    if (fill?.book === 'oswiki') makers.add(address(fill.maker, 'maker'));
  }
  return [...makers];
}

/** What the card shows per token; also the pins of the confirming request. */
export function sellBatchShown(guarded: Pick<GuardedSellBatch, 'fills'>): SellBatchShown[] {
  return guarded.fills.map(fill => ({ tokenId: fill.tokenId.toString(), bidId: fill.bidId, sellerNetWei: fill.amounts.sellerNetWei }));
}

/** A re-confirmed quote may only be sent while it fills exactly the shown tokens with the shown offers and payouts. */
export function isSellBatchUnchanged(guarded: Pick<GuardedSellBatch, 'fills'>, shown: SellBatchShown[]): boolean {
  const byToken = new Map(shown.map(entry => [entry.tokenId, entry]));
  if (byToken.size !== shown.length || guarded.fills.length !== shown.length) return false;
  return guarded.fills.every((fill) => {
    const entry = byToken.get(fill.tokenId.toString());
    return entry !== undefined && entry.bidId.toLowerCase() === fill.bidId && entry.sellerNetWei === fill.amounts.sellerNetWei;
  });
}

/** The rule of the OpenSea accept: fetched over a minute ago, or something in it runs out within a minute. */
export function isSellBatchStale(fetchedAtMs: number, guarded: Pick<GuardedSellBatch, 'expiresAt'>, nowMs: number): boolean {
  return isOpenSeaAcceptStale(fetchedAtMs, guarded, nowMs);
}
