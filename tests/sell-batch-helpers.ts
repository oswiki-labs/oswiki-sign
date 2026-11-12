import type { Address, Hex } from 'viem';

import type { SeaportAdvancedOrder } from '../src/abi.js';
import { OPENSEA_CONDUIT_KEY, WRAPPED_NATIVE, ZERO_ADDRESS, ZERO_BYTES32 } from '../src/constants.js';
import type { OpenSeaAcceptOrder } from '../src/seaport/opensea-offer.js';
import { pickOrderComponents } from '../src/seaport/order.js';
import type { SellBatchExpectation } from '../src/seaport/sell-batch.js';
import { hashOrderComponents } from '../src/seaport/sign.js';
import openSeaVectors from './fixtures/opensea-offer-fulfillment-vectors.json' with { type: 'json' };
import sellBatchVectors from './fixtures/sell-batch-vectors.json' with { type: 'json' };
import { fulfilledLog, TEST_ADDRESS, type Harness } from './helpers.js';

export { openSeaVectors, sellBatchVectors };

export const SB_SELLER = sellBatchVectors.seller as Address;
export const SB_CONTRACT = sellBatchVectors.contract as Address;
export const SB_BIDDER = sellBatchVectors.signer as Address;
export const SB_NOW = sellBatchVectors.now;

export type WireParameters = Record<string, unknown> & { offer: Array<Record<string, unknown>>; consideration: Array<Record<string, unknown>> };

export interface WireAdvanced {
  parameters: WireParameters;
  numerator: number;
  denominator: number;
  signature: string;
  extraData: string;
}

export interface WireResolver {
  orderIndex: number;
  side: number;
  index: number;
  identifier: string;
  criteriaProof: string[];
}

export interface WireFulfillment {
  offerComponents: Array<{ orderIndex: number; itemIndex: number }>;
  considerationComponents: Array<{ orderIndex: number; itemIndex: number }>;
}

export interface WireAmounts {
  offerWei: string;
  oswikiFeeWei: string;
  royaltyWei: string;
  otherFeesWei: string;
  sellerNetWei: string;
}

export interface WireFill {
  tokenId: string;
  book: 'oswiki' | 'opensea';
  bidId: string;
  kind: 'item' | 'collection' | 'criteria';
  maker: string;
  orderHash: string;
  counter: string;
  advancedOrder: WireAdvanced;
  mirrorOrder: WireAdvanced;
  criteriaResolvers: WireResolver[];
  fulfillments: WireFulfillment[];
  amounts: WireAmounts;
  expiresAt: number;
}

export interface WireMatch {
  orders: WireAdvanced[];
  criteriaResolvers: WireResolver[];
  fulfillments: WireFulfillment[];
  recipient: string;
}

export interface WireBatch {
  method: string;
  to: string;
  value: string;
  recipient: string;
  fulfillerConduitKey: string;
  currency: { address: string; symbol: string; decimals: number };
  approvals: { nft: { token: string; operator: string } };
  fills: WireFill[];
  skipped: Array<{ tokenId: string; bidId: string | null; code: string; message: string }>;
  unmatched: string[];
  openSeaChecked: boolean;
  amounts: WireAmounts;
  expiresAt: number;
  match: WireMatch;
}

const AMOUNT_FIELDS = ['offerWei', 'oswikiFeeWei', 'royaltyWei', 'otherFeesWei', 'sellerNetWei'] as const;

/** POST /v1/bids/sell-batch-data for the pinned request ['201', '200', '205'], as the backend answers it. */
export function sellBatchData(): WireBatch {
  return structuredClone(sellBatchVectors.expected.data) as unknown as WireBatch;
}

export const sellBatchExpectation = (overrides: Partial<SellBatchExpectation> = {}): SellBatchExpectation => ({
  chainId: sellBatchVectors.chainId,
  seller: sellBatchVectors.seller,
  contract: sellBatchVectors.contract,
  tokenIds: [...sellBatchVectors.request.tokenIds],
  counters: { [sellBatchVectors.signer]: 0n },
  nowSeconds: sellBatchVectors.now,
  ...overrides,
});

interface WirePair {
  advancedOrder: unknown;
  mirrorOrder: unknown;
  criteriaResolvers: unknown;
  fulfillments: unknown;
}

/** The backend's matchAdvancedOrders arguments for these pairs: offers first, then the seller orders. */
export function matchCallOf(pairs: WirePair[], recipient: string): WireMatch {
  const n = pairs.length;
  const place = (i: number) => (c: { orderIndex: number; itemIndex: number }) => ({ orderIndex: c.orderIndex === 0 ? i : n + i, itemIndex: c.itemIndex });
  return {
    orders: [...pairs.map(pair => pair.advancedOrder as WireAdvanced), ...pairs.map(pair => pair.mirrorOrder as WireAdvanced)],
    criteriaResolvers: pairs.flatMap((pair, i) => (pair.criteriaResolvers as WireResolver[]).map(r => ({ ...r, orderIndex: i }))),
    fulfillments: pairs.flatMap((pair, i) => (pair.fulfillments as WireFulfillment[]).map(f => ({
      offerComponents: f.offerComponents.map(place(i)),
      considerationComponents: f.considerationComponents.map(place(i)),
    }))),
    recipient,
  };
}

/** The match call, sums and expiry the backend assembles from these fills (OfferSellBatch::assemble). */
export function rebuildSellBatch(data: WireBatch): WireBatch {
  data.match = matchCallOf(data.fills, data.recipient);
  for (const field of AMOUNT_FIELDS) {
    data.amounts[field] = data.fills.reduce((sum, fill) => sum + BigInt(fill.amounts[field]), 0n).toString();
  }
  data.expiresAt = Math.min(...data.fills.map(fill => fill.expiresAt));
  return data;
}

/** Points the fill at the struct hash of its (edited) signed order. */
export function rehashSellFill(fill: WireFill): WireFill {
  const hash = hashOrderComponents(pickOrderComponents({ ...fill.advancedOrder.parameters, counter: fill.counter }));
  fill.orderHash = hash;
  fill.bidId = `${fill.book}-${hash}`;
  return fill;
}

export const sellFillBid = (data: WireBatch, index: number): WireParameters => data.fills[index]!.advancedOrder.parameters;
export const sellFillMirror = (data: WireBatch, index: number): WireParameters => data.fills[index]!.mirrorOrder.parameters;

/**
 * The pinned OpenSea offer turned into a collection offer for `units` NFTs, selling one unit of it for `tokenId`
 * (order type 3 fills partially; with one unit it stays a full restricted order).
 */
export function openSeaCollectionFill(tokenId: string, units: number): WireFill {
  const fill = structuredClone(sellBatchVectors.expected.data.fills[1]!) as unknown as WireFill;
  const parameters = fill.advancedOrder.parameters;
  const scale = (value: unknown) => (BigInt(value as string) * BigInt(units)).toString();
  parameters.orderType = units > 1 ? 3 : 2;
  parameters.offer[0] = { ...parameters.offer[0]!, startAmount: scale(parameters.offer[0]!.startAmount), endAmount: scale(parameters.offer[0]!.endAmount) };
  parameters.consideration = [
    { ...parameters.consideration[0]!, itemType: 4, identifierOrCriteria: '0', startAmount: String(units), endAmount: String(units) },
    ...parameters.consideration.slice(1).map(leg => ({ ...leg, startAmount: scale(leg.startAmount), endAmount: scale(leg.endAmount) })),
  ];
  fill.advancedOrder.denominator = units;
  fill.kind = 'collection';
  fill.tokenId = tokenId;
  fill.criteriaResolvers = [{ orderIndex: 0, side: 1, index: 0, identifier: tokenId, criteriaProof: [] }];
  fill.mirrorOrder.parameters.offer[0]!.identifierOrCriteria = tokenId;
  return rehashSellFill(fill);
}

/**
 * The pinned batch re-targeted at another seller: mirrors, recipients and the OpenSea zone authorization name
 * `seller`, the signed offers and their hashes stay as pinned. `tokenIds` keeps only those fills.
 */
export function sellBatchFor(seller: string, tokenIds?: string[]): WireBatch {
  const from = sellBatchVectors.seller.slice(2);
  const data = JSON.parse(JSON.stringify(sellBatchVectors.expected.data).replaceAll(from, seller.slice(2).toLowerCase())) as WireBatch;
  if (tokenIds) data.fills = data.fills.filter(fill => tokenIds.includes(fill.tokenId));
  return rebuildSellBatch(data);
}

export const SB_NOW_MS = SB_NOW * 1000;
export const SB_TOKENS = [...sellBatchVectors.request.tokenIds];
export const SB_SLUG = 'mutant-ape-yacht-club';
export const SB_NAME = 'Mutant Ape Yacht Club';

export interface SellBatchRequestBody {
  chainId: number;
  fulfiller: string;
  contract: string;
  tokenIds: string[];
  pins?: Array<{ tokenId: string; bidId: string }>;
}

export interface SellBatchSetup {
  requests: SellBatchRequestBody[];
  /** What the API answers: by default the pinned fills of the requested tokens, re-targeted at the caller. */
  answer: (data: WireBatch, request: SellBatchRequestBody, call: number) => unknown;
}

/** A harness wallet that holds the pinned tokens, the collection profile with a floor, and the sell-batch route. */
export function setupSellBatch(h: Harness, options: { floor?: number | null; approved?: boolean; held?: string[] } = {}): SellBatchSetup {
  const setup: SellBatchSetup = { requests: [], answer: data => data };
  for (const tokenId of options.held ?? SB_TOKENS) h.chain.owners.set(`${SB_CONTRACT}:${tokenId}`, TEST_ADDRESS);
  if (options.approved !== false) h.chain.approvals.add(SB_CONTRACT);
  const profile = () => ({ address: SB_CONTRACT, name: SB_NAME, slug: SB_SLUG, verified: true, stats: { floorPrice: options.floor === undefined ? 0.9 : options.floor, currency: 'ETH' } });
  h.api.routes.set(`GET /v1/collections/${SB_CONTRACT}`, profile);
  h.api.routes.set(`GET /v1/collections/${SB_SLUG}`, profile);
  h.api.routes.set('GET /v1/listings', () => []);
  h.api.routes.set('POST /v1/bids/sell-batch-data', (body) => {
    const request = body as SellBatchRequestBody;
    setup.requests.push(request);
    const data = sellBatchFor(request.fulfiller, request.tokenIds);
    data.unmatched = request.tokenIds.filter(tokenId => !data.fills.some(fill => fill.tokenId === tokenId));
    return setup.answer(data, request, setup.requests.length);
  });
  return setup;
}

/** Seaport's OrderFulfilled of every pinned offer that sells one of `tokenIds`. */
export function sellBatchFillLogs(tokenIds: string[] = SB_TOKENS) {
  return sellBatchFor(TEST_ADDRESS, tokenIds).fills.map(fill => fulfilledLog(fill.orderHash as Hex, fill.maker as Address, { token: SB_CONTRACT, identifier: BigInt(fill.tokenId) }));
}

/** The pinned calldata with the pinned seller's 20 bytes swapped for `seller`: mirrors, recipient and zone authorization. */
export function pinnedCalldataFor(seller: string): Hex {
  return sellBatchVectors.expected.calldata.replaceAll(sellBatchVectors.seller.slice(2), seller.slice(2).toLowerCase()) as Hex;
}

export type OpenSeaVectorName = keyof typeof openSeaVectors.vectors;
export type OpenSeaMatchVectorName = keyof typeof openSeaVectors.match.vectors;

export const OS_SELLER = openSeaVectors.seller as Address;
export const OS_CONTRACT = openSeaVectors.vectors.item.contract as Address;
export const OS_NOW = openSeaVectors.now;
export const OS_MATCH_NOW = openSeaVectors.match.now;

export type WireOpenSeaOrder = OpenSeaAcceptOrder & WirePair & {
  bidId: string;
  tokenId: string;
  counter: string;
  advancedOrder: WireAdvanced;
  mirrorOrder: WireAdvanced;
  criteriaResolvers: WireResolver[];
  fulfillments: WireFulfillment[];
  amounts: { offerWei: string; feeWei: string; sellerNetWei: string };
};

const route = (from: number, to: number, item: number): WireFulfillment => ({
  offerComponents: [{ orderIndex: from, itemIndex: 0 }],
  considerationComponents: [{ orderIndex: to, itemIndex: item }],
});

/**
 * The API's accept order for one captured fulfillAdvancedOrder vector, converted to the match form the way the
 * backend does it: the same signed offer plus a seller mirror for the net.
 */
export function openSeaOrder(name: OpenSeaVectorName, tokenId: string = openSeaVectors.vectors[name].tokenId): WireOpenSeaOrder {
  const vector = structuredClone(openSeaVectors.vectors[name]);
  const input = vector.fulfillment.fulfillment_data.transaction.input_data;
  const parameters = input.advancedOrder.parameters;
  const net = vector.expected.sellerNetWei;
  return {
    bidId: `opensea-${vector.orderHash}`,
    orderHash: vector.orderHash,
    kind: vector.kind,
    tokenId,
    quantity: 1,
    erc1155: false,
    maker: vector.maker,
    counter: vector.expected.counter,
    advancedOrder: {
      parameters: { ...parameters, totalOriginalConsiderationItems: Number(parameters.totalOriginalConsiderationItems) },
      numerator: input.advancedOrder.numerator,
      denominator: input.advancedOrder.denominator,
      signature: input.advancedOrder.signature,
      extraData: input.advancedOrder.extraData,
    },
    criteriaResolvers: input.criteriaResolvers.map(r => ({
      orderIndex: 0,
      side: r.side,
      index: 0,
      identifier: tokenId,
      criteriaProof: name === 'criteria' && tokenId === '205' ? [...openSeaVectors.batch.criteriaProof205] : [...r.criteriaProof],
    })),
    fulfillerConduitKey: openSeaVectors.openSeaConduitKey,
    mirrorOrder: {
      parameters: {
        offerer: openSeaVectors.seller,
        zone: ZERO_ADDRESS,
        offer: [{ itemType: 2, token: vector.contract, identifierOrCriteria: tokenId, startAmount: '1', endAmount: '1' }],
        consideration: [{ itemType: 1, token: openSeaVectors.currency, identifierOrCriteria: '0', startAmount: net, endAmount: net, recipient: openSeaVectors.seller }],
        orderType: 0,
        startTime: parameters.startTime,
        endTime: parameters.endTime,
        zoneHash: ZERO_BYTES32,
        salt: '0',
        conduitKey: openSeaVectors.openSeaConduitKey,
        totalOriginalConsiderationItems: 1,
      },
      numerator: 1,
      denominator: 1,
      signature: '0x',
      extraData: '0x',
    },
    fulfillments: [route(1, 0, 0), ...parameters.consideration.slice(1).map((_, k) => route(0, 0, k + 1)), route(0, 1, 0)],
    amounts: { offerWei: vector.expected.offerWei, feeWei: vector.expected.feeWei, sellerNetWei: net },
    expiresAt: vector.expected.extraDataExpiresAt,
  };
}

const numberComponents = (components: Array<{ orderIndex: string | number; itemIndex: string | number }>) =>
  components.map(c => ({ orderIndex: Number(c.orderIndex), itemIndex: Number(c.itemIndex) }));

const asAdvanced = (raw: { parameters: Record<string, unknown>; numerator: number; denominator: number; signature: string; extraData: string }): WireAdvanced => ({
  parameters: { ...raw.parameters, totalOriginalConsiderationItems: Number(raw.parameters.totalOriginalConsiderationItems) } as unknown as WireParameters,
  numerator: raw.numerator,
  denominator: raw.denominator,
  signature: raw.signature,
  extraData: raw.extraData,
});

/** A captured matchAdvancedOrders answer of OpenSea as the API serves it. */
export function openSeaMatchOrder(name: OpenSeaMatchVectorName): WireOpenSeaOrder {
  const vector = structuredClone(openSeaVectors.match.vectors[name]);
  const input = vector.fulfillment.fulfillment_data.transaction.input_data;
  const [offer, mirror] = input.orders;
  return {
    bidId: `opensea-${vector.orderHash}`,
    orderHash: vector.orderHash,
    kind: vector.kind,
    tokenId: vector.tokenId,
    quantity: 1,
    erc1155: false,
    maker: vector.maker,
    counter: vector.counter,
    advancedOrder: asAdvanced(offer!),
    criteriaResolvers: input.criteriaResolvers.map(r => ({ orderIndex: 0, side: r.side, index: 0, identifier: vector.tokenId, criteriaProof: [...r.criteriaProof] })),
    fulfillerConduitKey: mirror!.parameters.conduitKey,
    mirrorOrder: asAdvanced(mirror!),
    fulfillments: input.fulfillments.map(f => ({ offerComponents: numberComponents(f.offerComponents), considerationComponents: numberComponents(f.considerationComponents) })),
    amounts: { offerWei: vector.expected.offerWei, feeWei: vector.expected.feeWei, sellerNetWei: vector.expected.sellerNetWei },
    expiresAt: vector.expected.expiresAt,
  };
}

/** A minimal offer of `offerer` for one NFT of `token` and the seller order that takes it, for transaction shape checks. */
export function shapePair(offerer: Address, seller: Address, token: Address, tokenId = 1n): [SeaportAdvancedOrder, SeaportAdvancedOrder] {
  const currency = WRAPPED_NATIVE[1]!;
  const base = { zone: ZERO_ADDRESS as Address, orderType: 0, startTime: 0n, endTime: 1n, zoneHash: ZERO_BYTES32, salt: 0n, totalOriginalConsiderationItems: 1n };
  const paid = { itemType: 1, token: currency, identifierOrCriteria: 0n, startAmount: 10n ** 18n, endAmount: 10n ** 18n };
  const nft = { itemType: 2, token, identifierOrCriteria: tokenId, startAmount: 1n, endAmount: 1n };
  return [
    { parameters: { ...base, offerer, offer: [paid], consideration: [{ ...nft, recipient: offerer }], conduitKey: ZERO_BYTES32 }, numerator: 1n, denominator: 1n, signature: '0x00' as Hex, extraData: '0x' },
    { parameters: { ...base, offerer: seller, offer: [nft], consideration: [{ ...paid, recipient: seller }], conduitKey: OPENSEA_CONDUIT_KEY }, numerator: 1n, denominator: 1n, signature: '0x', extraData: '0x' },
  ];
}
