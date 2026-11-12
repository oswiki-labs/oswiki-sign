import { encodeAbiParameters, keccak256, type Address, type Hex } from 'viem';

import type { SeaportAdvancedOrder, SeaportCriteriaResolver, SeaportFulfillment } from '../abi.js';
import { OPENSEA_CONDUIT_KEY, ZERO_ADDRESS, ZERO_BYTES32 } from '../constants.js';
import { SEAPORT_ITEM_TYPE } from './order.js';
import { hashOrderComponents } from './sign.js';

export const OPENSEA_ACCEPT_REFETCH_MS = 60_000;
const EXTRA_DATA_MIN_SECONDS = 30;
const MIN_LIFETIME_SECONDS = 60;
const ERC1155_WITH_CRITERIA = 5;
const PARTIAL_ORDER_TYPES = new Set([1, 3]);
const FULL_OPEN = 0;
const PARTIAL_OPEN = 1;

export class OpenSeaOfferGuardError extends Error {
  constructor(readonly reason: string) {
    super(`OpenSea offer rejected: ${reason}. Nothing was sent.`);
    this.name = 'OpenSeaOfferGuardError';
  }
}

export type OpenSeaOfferKind = 'item' | 'collection' | 'criteria';

/** One OpenSea offer as the API serves it for a match: the signed offer, the unsigned seller order and the pair's routes. */
export interface OpenSeaAcceptOrder {
  bidId?: unknown;
  orderHash?: unknown;
  kind?: unknown;
  tokenId?: unknown;
  quantity?: unknown;
  erc1155?: unknown;
  maker?: unknown;
  counter?: unknown;
  advancedOrder?: unknown;
  criteriaResolvers?: unknown;
  fulfillerConduitKey?: unknown;
  mirrorOrder?: unknown;
  fulfillments?: unknown;
  amounts?: { offerWei?: unknown; feeWei?: unknown; sellerNetWei?: unknown } | null;
  expiresAt?: unknown;
}

export interface OpenSeaMatchCallData {
  orders?: unknown;
  criteriaResolvers?: unknown;
  fulfillments?: unknown;
  recipient?: unknown;
}

export interface OpenSeaAcceptExpectation {
  chainId: number;
  seller: string;
  contract: string;
  /** token id => units the seller chose; every order must sell exactly one of these. */
  tokens: Record<string, number>;
}

export interface GuardedOpenSeaOrder {
  bidId: string;
  orderHash: Hex;
  kind: OpenSeaOfferKind;
  tokenId: bigint;
  quantity: number;
  maker: Address;
  order: SeaportAdvancedOrder;
  resolvers: SeaportCriteriaResolver[];
  /** The unsigned seller order and the pair's fulfillments (0 = offer, 1 = seller order). */
  mirror: SeaportAdvancedOrder;
  fulfillments: SeaportFulfillment[];
  offerWei: bigint;
  feeWei: bigint;
  sellerNetWei: bigint;
  expiresAt: number;
}

export interface MatchCall {
  orders: SeaportAdvancedOrder[];
  criteriaResolvers: SeaportCriteriaResolver[];
  fulfillments: SeaportFulfillment[];
}

/** A signed offer and its unsigned seller order; resolvers and fulfillments are pair-local (0 = offer, 1 = seller order). */
export type MatchPair = Pick<GuardedOpenSeaOrder, 'order' | 'mirror' | 'resolvers' | 'fulfillments'>;

const fail = (reason: string): never => {
  throw new OpenSeaOfferGuardError(reason);
};

const lower = (value: unknown, field: string): string => {
  if (typeof value !== 'string') fail(`${field} missing`);
  return (value as string).toLowerCase();
};

const address = (value: unknown, field: string): Address => {
  const v = lower(value, field);
  if (!/^0x[0-9a-f]{40}$/.test(v)) fail(`${field} is not an address`);
  return v as Address;
};

const bytes32 = (value: unknown, field: string): Hex => {
  const v = lower(value, field);
  if (!/^0x[0-9a-f]{64}$/.test(v)) fail(`${field} is not bytes32`);
  return v as Hex;
};

const bytes = (value: unknown, field: string): Hex => {
  const v = lower(value, field);
  if (!/^0x([0-9a-f]{2})*$/.test(v) || v.length > 4098) fail(`${field} is not bytes`);
  return v as Hex;
};

const uint = (value: unknown, field: string): bigint => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,78}$/.test(value)) return BigInt(value);
  return fail(`${field} is not a uint`);
};

const small = (value: unknown, field: string): number => {
  const n = uint(value, field);
  if (n > 1_000_000_000n) fail(`${field} out of range`);
  return Number(n);
};

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? value as Record<string, unknown> : {});

const list = (value: unknown, field: string): Array<Record<string, unknown>> => {
  if (!Array.isArray(value)) fail(`${field} missing`);
  return (value as unknown[]).map(record);
};

/** Seaport criteria proof: keccak256(uint256 id) leaf, pairs hashed in ascending order. */
export function criteriaProofMatches(tokenId: bigint, proof: Hex[], root: bigint): boolean {
  let node = keccak256(encodeAbiParameters([{ type: 'uint256' }], [tokenId])).toLowerCase();
  for (const raw of proof) {
    const sibling = raw.toLowerCase();
    node = keccak256((node < sibling ? `${node}${sibling.slice(2)}` : `${sibling}${node.slice(2)}`) as Hex).toLowerCase();
  }
  return BigInt(node) === root;
}

function parseParameters(raw: unknown, label: string): SeaportAdvancedOrder['parameters'] {
  if (raw === null || typeof raw !== 'object') return fail(`${label} parameters missing`);
  const p = raw as Record<string, unknown>;
  const offer = (Array.isArray(p.offer) ? p.offer : []).map(record).map((item, i) => ({
    itemType: small(item.itemType, `${label} offer[${i}].itemType`),
    token: address(item.token, `${label} offer[${i}].token`),
    identifierOrCriteria: uint(item.identifierOrCriteria, `${label} offer[${i}].identifier`),
    startAmount: uint(item.startAmount, `${label} offer[${i}].startAmount`),
    endAmount: uint(item.endAmount, `${label} offer[${i}].endAmount`),
  }));
  const consideration = (Array.isArray(p.consideration) ? p.consideration : []).map(record).map((item, i) => ({
    itemType: small(item.itemType, `${label} consideration[${i}].itemType`),
    token: address(item.token, `${label} consideration[${i}].token`),
    identifierOrCriteria: uint(item.identifierOrCriteria, `${label} consideration[${i}].identifier`),
    startAmount: uint(item.startAmount, `${label} consideration[${i}].startAmount`),
    endAmount: uint(item.endAmount, `${label} consideration[${i}].endAmount`),
    recipient: address(item.recipient, `${label} consideration[${i}].recipient`),
  }));
  const parameters = {
    offerer: address(p.offerer, `${label} offerer`),
    zone: address(p.zone, `${label} zone`),
    offer,
    consideration,
    orderType: small(p.orderType, `${label} orderType`),
    startTime: uint(p.startTime, `${label} startTime`),
    endTime: uint(p.endTime, `${label} endTime`),
    zoneHash: bytes32(p.zoneHash, `${label} zoneHash`),
    salt: uint(p.salt, `${label} salt`),
    conduitKey: bytes32(p.conduitKey, `${label} conduitKey`),
    totalOriginalConsiderationItems: uint(p.totalOriginalConsiderationItems, `${label} totalOriginalConsiderationItems`),
  };
  if (parameters.totalOriginalConsiderationItems !== BigInt(consideration.length) || consideration.length === 0) fail(`${label} consideration count`);
  return parameters;
}

function parseAdvanced(raw: unknown, label: string): SeaportAdvancedOrder {
  const ao = record(raw);
  return {
    parameters: parseParameters(ao.parameters, label),
    numerator: uint(ao.numerator, `${label} numerator`),
    denominator: uint(ao.denominator, `${label} denominator`),
    signature: bytes(ao.signature ?? '0x', `${label} signature`),
    extraData: bytes(ao.extraData ?? '0x', `${label} extraData`),
  };
}

function parseResolver(r: Record<string, unknown>, label: string): SeaportCriteriaResolver {
  if (!Array.isArray(r.criteriaProof)) fail(`${label} proof missing`);
  return {
    orderIndex: uint(r.orderIndex, `${label} orderIndex`),
    side: small(r.side, `${label} side`),
    index: uint(r.index, `${label} index`),
    identifier: uint(r.identifier, `${label} identifier`),
    criteriaProof: (r.criteriaProof as unknown[]).map((node, i) => bytes32(node, `${label} proof[${i}]`)),
  };
}

function parseFulfillment(f: Record<string, unknown>, label: string): SeaportFulfillment {
  const components = (value: unknown, side: string) => list(value, `${label} ${side}`).map((c, i) => ({
    orderIndex: uint(c.orderIndex, `${label} ${side}[${i}].orderIndex`),
    itemIndex: uint(c.itemIndex, `${label} ${side}[${i}].itemIndex`),
  }));
  return { offerComponents: components(f.offerComponents, 'offerComponents'), considerationComponents: components(f.considerationComponents, 'considerationComponents') };
}

/** The unsigned seller order of a match: no zone, full fill, exactly the chosen units, pays only the seller in the offer currency. */
function checkMirror(raw: OpenSeaAcceptOrder, mirror: SeaportAdvancedOrder, expected: OpenSeaAcceptExpectation, seller: Address, currency: Address, now: number): bigint {
  const p = mirror.parameters;
  if (p.offerer !== seller || p.zone !== ZERO_ADDRESS || p.zoneHash !== ZERO_BYTES32 || (p.orderType !== FULL_OPEN && p.orderType !== PARTIAL_OPEN)) fail('seller order');
  if (p.conduitKey !== OPENSEA_CONDUIT_KEY && p.conduitKey !== ZERO_BYTES32) fail('seller order conduit');
  if (p.conduitKey !== lower(raw.fulfillerConduitKey, 'order conduit')) fail('seller order conduit');
  if (p.startTime > BigInt(now) || p.endTime <= BigInt(now)) fail('seller order window');
  if (mirror.numerator !== 1n || mirror.denominator !== 1n || mirror.signature !== '0x' || mirror.extraData !== '0x') fail('seller order fill');

  const [nft] = p.offer;
  const nftType = raw.erc1155 === true ? SEAPORT_ITEM_TYPE.ERC1155 : SEAPORT_ITEM_TYPE.ERC721;
  if (p.offer.length !== 1 || !nft || nft.itemType !== nftType || nft.token !== expected.contract.toLowerCase()
    || nft.identifierOrCriteria !== uint(raw.tokenId, 'tokenId') || nft.startAmount !== nft.endAmount || nft.startAmount !== BigInt(small(raw.quantity, 'quantity'))) {
    fail('seller order item');
  }

  let payment = 0n;
  for (const leg of p.consideration) {
    if (leg.itemType !== SEAPORT_ITEM_TYPE.ERC20 || leg.token !== currency || leg.identifierOrCriteria !== 0n || leg.startAmount !== leg.endAmount || leg.recipient !== seller) {
      fail('seller order payment');
    }
    payment += leg.startAmount;
  }
  return payment;
}

/** Every consideration item of both orders exactly once: the NFT leg only from the seller order's NFT, every currency leg only from the maker's currency. */
function checkFulfillments(raw: unknown, offerLegs: number, mirrorLegs: number): SeaportFulfillment[] {
  const fulfillments = list(raw, 'fulfillments').map((f, i) => parseFulfillment(f, `fulfillment[${i}]`));
  if (fulfillments.length !== offerLegs + mirrorLegs) fail('fulfillment count');
  const covered = new Set<string>();
  for (const f of fulfillments) {
    const [from] = f.offerComponents;
    const [to] = f.considerationComponents;
    if (f.offerComponents.length !== 1 || f.considerationComponents.length !== 1 || !from || !to) return fail('fulfillment shape');
    if (to.orderIndex > 1n || from.orderIndex > 1n) fail('fulfillment order');
    const legs = to.orderIndex === 0n ? offerLegs : mirrorLegs;
    const key = `${to.orderIndex}:${to.itemIndex}`;
    if (to.itemIndex >= BigInt(legs) || covered.has(key)) fail('fulfillment coverage');
    covered.add(key);
    const nftLeg = to.orderIndex === 0n && to.itemIndex === 0n;
    const source = nftLeg ? [1n, 0n] : [0n, 0n];
    if (from.orderIndex !== source[0] || from.itemIndex !== source[1]) fail('fulfillment routing');
  }
  return fulfillments;
}

/** Each token once; an order twice only when it allows partial fills and its shares add up to at most the whole order (a multi-unit offer). */
export function assertDistinctFills(orders: Array<Pick<GuardedOpenSeaOrder, 'tokenId' | 'orderHash'> & { order: { parameters: { orderType: number }; numerator: bigint; denominator: bigint } }>): void {
  if (new Set(orders.map(o => o.tokenId.toString())).size !== orders.length) fail('duplicate token or order');
  const shares = new Map<string, [bigint, bigint]>();
  for (const o of orders) {
    const share = shares.get(o.orderHash);
    if (share && !PARTIAL_ORDER_TYPES.has(o.order.parameters.orderType)) fail('duplicate token or order');
    const [num, den] = share ?? [0n, 1n];
    shares.set(o.orderHash, [num * o.order.denominator + o.order.numerator * den, den * o.order.denominator]);
  }
  for (const [num, den] of shares.values()) {
    if (num > den) fail('duplicate token or order');
  }
}

/**
 * One OpenSea offer of a match: hash, legs, criteria proof, zone authorization for this seller, amounts,
 * the seller order and every fulfillment. Its signature is left to Seaport and the simulation.
 */
export function parseOrder(raw: OpenSeaAcceptOrder, expected: OpenSeaAcceptExpectation, seller: Address, currency: Address, now: number): GuardedOpenSeaOrder {
  const ao = record(raw.advancedOrder);
  const parameters = parseParameters(ao.parameters, 'offer');
  const { offer, consideration } = parameters;

  const counter = uint(raw.counter, 'counter');
  const { totalOriginalConsiderationItems: _total, ...components } = parameters;
  const orderHash = hashOrderComponents({ ...components, counter }).toLowerCase() as Hex;
  const givenHash = lower(raw.orderHash, 'orderHash');
  const bidId = lower(raw.bidId, 'bidId');
  if (orderHash !== givenHash || bidId !== `opensea-${orderHash}`) fail('order hash');
  if (parameters.offerer === seller) fail('own offer');
  if (parameters.startTime > BigInt(now) || parameters.endTime <= BigInt(now + MIN_LIFETIME_SECONDS)) fail('offer window');

  const [paid] = offer;
  if (offer.length !== 1 || !paid || paid.itemType !== SEAPORT_ITEM_TYPE.ERC20 || paid.token !== currency || paid.startAmount !== paid.endAmount || paid.startAmount === 0n) {
    return fail('offer item');
  }

  const kind: OpenSeaOfferKind = raw.kind === 'item' || raw.kind === 'collection' || raw.kind === 'criteria' ? raw.kind : fail('offer kind');
  const tokenId = uint(raw.tokenId, 'tokenId');
  const quantity = small(raw.quantity, 'quantity');
  if (expected.tokens[tokenId.toString()] !== quantity) fail('token or quantity was not chosen');
  const nft = consideration[0]!;
  const erc1155 = raw.erc1155 === true;
  const nftType = kind === 'item'
    ? (erc1155 ? SEAPORT_ITEM_TYPE.ERC1155 : SEAPORT_ITEM_TYPE.ERC721)
    : (erc1155 ? ERC1155_WITH_CRITERIA : SEAPORT_ITEM_TYPE.ERC721_WITH_CRITERIA);
  if (nft.itemType !== nftType || nft.token !== expected.contract.toLowerCase() || nft.recipient !== parameters.offerer
    || nft.startAmount !== nft.endAmount || nft.startAmount === 0n) {
    fail('nft leg');
  }
  if (kind === 'item' && nft.identifierOrCriteria !== tokenId) fail('item token');
  if (kind === 'collection' && nft.identifierOrCriteria !== 0n) fail('collection root');
  if (kind === 'criteria' && nft.identifierOrCriteria === 0n) fail('criteria root');

  let fees = 0n;
  for (const leg of consideration.slice(1)) {
    if (leg.itemType !== SEAPORT_ITEM_TYPE.ERC20 || leg.token !== currency || leg.startAmount !== leg.endAmount || leg.recipient === seller || leg.recipient === ZERO_ADDRESS) {
      fail('fee leg');
    }
    fees += leg.startAmount;
  }
  if (fees >= paid.startAmount) fail('fees exceed offer');

  const rawResolvers: unknown[] = Array.isArray(raw.criteriaResolvers) ? raw.criteriaResolvers : fail('resolvers missing');
  const resolvers: SeaportCriteriaResolver[] = [];
  if (kind === 'item') {
    if (rawResolvers.length !== 0) fail('unexpected resolver');
  } else {
    if (rawResolvers.length !== 1 || !rawResolvers[0]) return fail('resolver count');
    const r = record(rawResolvers[0]);
    const proof = (Array.isArray(r.criteriaProof) ? r.criteriaProof as unknown[] : fail('proof missing')).map((node, i) => bytes32(node, `proof[${i}]`));
    if (uint(r.side, 'side') !== 1n || uint(r.index, 'index') !== 0n || uint(r.identifier, 'identifier') !== tokenId) fail('resolver target');
    if (uint(r.orderIndex, 'resolver orderIndex') !== 0n) fail('resolver order');
    const root = nft.identifierOrCriteria;
    if (root === 0n ? proof.length !== 0 : !criteriaProofMatches(tokenId, proof, root)) fail('criteria proof');
    resolvers.push({ orderIndex: 0n, side: 1, index: 0n, identifier: tokenId, criteriaProof: proof });
  }

  const numerator = uint(ao.numerator, 'numerator');
  const denominator = uint(ao.denominator, 'denominator');
  if (numerator === 0n || denominator < numerator || numerator * nft.startAmount !== BigInt(quantity) * denominator) fail('fraction');
  if (numerator !== denominator && !PARTIAL_ORDER_TYPES.has(parameters.orderType)) fail('partial fill on a full order');

  const extraData = bytes(ao.extraData ?? '0x', 'extraData');
  let expiresAt = Number(parameters.endTime);
  if (parameters.orderType >= 2) {
    if (extraData.length < 2 + 58 || extraData.slice(2, 4) !== '00' || `0x${extraData.slice(4, 44)}` !== seller) fail('zone authorization');
    const zoneExpiry = Number(BigInt(`0x${extraData.slice(44, 60)}`));
    if (zoneExpiry <= now + EXTRA_DATA_MIN_SECONDS) fail('zone authorization expired');
    expiresAt = Math.min(expiresAt, zoneExpiry);
  }

  const part = (amount: bigint) => {
    if ((amount * numerator) % denominator !== 0n) fail('inexact fraction');
    return (amount * numerator) / denominator;
  };
  const offerWei = part(paid.startAmount);
  const feeWei = consideration.slice(1).reduce((sum, leg) => sum + part(leg.startAmount), 0n);
  const sellerNetWei = offerWei - feeWei;
  const amounts = record(raw.amounts);
  if (uint(amounts.offerWei, 'amounts.offerWei') !== offerWei || uint(amounts.feeWei, 'amounts.feeWei') !== feeWei || uint(amounts.sellerNetWei, 'amounts.sellerNetWei') !== sellerNetWei) {
    fail('amounts');
  }

  if (raw.mirrorOrder === undefined) fail('seller order missing');
  const mirror = parseAdvanced(raw.mirrorOrder, 'seller order');
  if (checkMirror(raw, mirror, expected, seller, currency, now) > sellerNetWei) fail('seller order asks more than the offer pays');
  const fulfillments = checkFulfillments(raw.fulfillments, consideration.length, mirror.parameters.consideration.length);
  expiresAt = Math.min(expiresAt, Number(mirror.parameters.endTime));

  return {
    bidId,
    orderHash,
    kind,
    tokenId,
    quantity,
    maker: parameters.offerer,
    order: { parameters, numerator, denominator, signature: bytes(ao.signature, 'signature'), extraData },
    resolvers,
    mirror,
    fulfillments,
    offerWei,
    feeWei,
    sellerNetWei,
    expiresAt,
  };
}

/** Every offer first, then the seller orders in the same order: pair i is orders[i] + orders[n + i]. */
export function buildMatchCall(orders: MatchPair[]): MatchCall {
  const n = BigInt(orders.length);
  const place = (i: number) => (c: { orderIndex: bigint; itemIndex: bigint }) => ({
    orderIndex: c.orderIndex === 0n ? BigInt(i) : n + BigInt(i),
    itemIndex: c.itemIndex,
  });
  return {
    orders: [...orders.map(o => o.order), ...orders.map(o => o.mirror)],
    criteriaResolvers: orders.flatMap((o, i) => o.resolvers.map(r => ({ ...r, orderIndex: BigInt(i) }))),
    fulfillments: orders.flatMap((o, i) => o.fulfillments.map(f => ({
      offerComponents: f.offerComponents.map(place(i)),
      considerationComponents: f.considerationComponents.map(place(i)),
    }))),
  };
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

/** The API's matchAdvancedOrders arguments must be exactly the ones built here from the guarded pairs. */
export function checkMatchCall(raw: OpenSeaMatchCallData | null | undefined, built: MatchCall, seller: Address): void {
  if (!raw || typeof raw !== 'object') return fail('match call missing');
  if (lower(raw.recipient, 'match recipient') !== seller) fail('match recipient');
  if (!Array.isArray(raw.orders)) fail('match orders missing');
  const parsed: MatchCall = {
    orders: (raw.orders as unknown[]).map((o, i) => parseAdvanced(o, `match order[${i}]`)),
    criteriaResolvers: list(raw.criteriaResolvers, 'match resolvers').map((r, i) => parseResolver(r, `match resolver[${i}]`)),
    fulfillments: list(raw.fulfillments, 'match fulfillments').map((f, i) => parseFulfillment(f, `match fulfillment[${i}]`)),
  };
  if (canonical(parsed) !== canonical(built)) fail('match call');
}

/** Accept data older than a minute, or a zone authorization close to running out, is fetched again before sending. */
export function isOpenSeaAcceptStale(fetchedAtMs: number, guarded: { expiresAt: number }, nowMs: number): boolean {
  return nowMs - fetchedAtMs > OPENSEA_ACCEPT_REFETCH_MS || guarded.expiresAt * 1000 - nowMs < OPENSEA_ACCEPT_REFETCH_MS;
}
