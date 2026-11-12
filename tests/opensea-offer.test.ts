import { decodeFunctionData, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { encodeMatchAdvancedOrders, MATCH_ADVANCED_ORDERS_ABI } from '../src/abi.js';
import {
  assertDistinctFills,
  buildMatchCall,
  checkMatchCall,
  criteriaProofMatches,
  isOpenSeaAcceptStale,
  OpenSeaOfferGuardError,
  parseOrder,
  type GuardedOpenSeaOrder,
  type OpenSeaAcceptExpectation,
} from '../src/seaport/opensea-offer.js';
import {
  matchCallOf,
  OS_CONTRACT,
  OS_MATCH_NOW,
  OS_NOW,
  OS_SELLER,
  openSeaMatchOrder,
  openSeaOrder,
  openSeaVectors,
  type OpenSeaMatchVectorName,
  type OpenSeaVectorName,
  type WireOpenSeaOrder,
} from './sell-batch-helpers.js';

const OTHER = '0x00000000000000000000000000000000000000aa';
const CURRENCY = openSeaVectors.currency as Address;
const PRISTINE = JSON.stringify(openSeaVectors);

const expectation = (tokens: Record<string, number> = { 200: 1 }, extra: Partial<OpenSeaAcceptExpectation> = {}): OpenSeaAcceptExpectation => ({
  chainId: 1,
  seller: OS_SELLER,
  contract: OS_CONTRACT,
  tokens,
  ...extra,
});

const guard = (raw: WireOpenSeaOrder, tokens?: Record<string, number>, now = OS_NOW, seller: Address = OS_SELLER): GuardedOpenSeaOrder =>
  parseOrder(raw, expectation(tokens, { seller }), seller, CURRENCY, now);

const encode = (orders: GuardedOpenSeaOrder[], seller: Address): Hex => {
  const call = buildMatchCall(orders);
  return encodeMatchAdvancedOrders(call.orders, call.criteriaResolvers, call.fulfillments, seller);
};

const routes = (data: Hex) => decodeFunctionData({ abi: MATCH_ADVANCED_ORDERS_ABI, data: data.slice(0, -8) as Hex }).args[2]
  .map(f => [f.offerComponents.map(c => [Number(c.orderIndex), Number(c.itemIndex)]), f.considerationComponents.map(c => [Number(c.orderIndex), Number(c.itemIndex)])]);

function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(OpenSeaOfferGuardError);
    expect((err as Error).message).toBe(`OpenSea offer rejected: ${(err as OpenSeaOfferGuardError).reason}. Nothing was sent.`);
    return (err as OpenSeaOfferGuardError).reason;
  }
  throw new Error('the guard accepted the tampered order');
}

describe('parseOrder + buildMatchCall for converted fulfillAdvancedOrder answers', () => {
  it.each(['item', 'collection', 'criteria'] as OpenSeaVectorName[])('encodes the converted %s vector as the pinned matchAdvancedOrders calldata', (name) => {
    const vector = openSeaVectors.vectors[name];
    const signed = vector.fulfillment.fulfillment_data.transaction.input_data.advancedOrder;
    const order = guard(openSeaOrder(name));
    const data = encode([order], OS_SELLER);
    const [orders, resolvers, , recipient] = decodeFunctionData({ abi: MATCH_ADVANCED_ORDERS_ABI, data: data.slice(0, -8) as Hex }).args;

    expect(order.orderHash).toBe(vector.orderHash);
    expect(order.bidId).toBe(`opensea-${vector.orderHash}`);
    expect(order.maker).toBe(vector.maker);
    expect(order.kind).toBe(vector.kind);
    expect(order.sellerNetWei).toBe(BigInt(vector.expected.sellerNetWei));
    expect(order.feeWei).toBe(BigInt(vector.expected.feeWei));
    expect(order.offerWei).toBe(BigInt(vector.expected.offerWei));
    expect(order.expiresAt).toBe(vector.expected.extraDataExpiresAt);
    expect(data).toBe(vector.expected.calldata);
    expect(data.slice(0, 10)).toBe('0xf2d12b12');
    expect([orders[0]!.signature, orders[0]!.extraData]).toEqual([signed.signature.toLowerCase(), signed.extraData.toLowerCase()]);
    expect(orders[1]).toMatchObject({ numerator: 1n, denominator: 1n, signature: '0x', extraData: '0x' });
    expect(orders[1]!.parameters.offerer.toLowerCase()).toBe(OS_SELLER);
    expect(orders[1]!.parameters.offer.map(item => [item.itemType, item.token.toLowerCase(), item.identifierOrCriteria, item.startAmount])).toEqual([[2, OS_CONTRACT, 200n, 1n]]);
    expect(orders[1]!.parameters.consideration.map(leg => [leg.itemType, leg.startAmount, leg.recipient.toLowerCase()])).toEqual([[1, BigInt(vector.expected.sellerNetWei), OS_SELLER]]);
    expect(resolvers).toHaveLength(name === 'item' ? 0 : 1);
    expect(recipient.toLowerCase()).toBe(OS_SELLER);
    expect(routes(data)).toEqual([[[[1, 0]], [[0, 0]]], [[[0, 0]], [[0, 1]]], [[[0, 0]], [[1, 0]]]]);
  });

  it('encodes the converted batch as one matchAdvancedOrders: offers first, then seller orders, re-indexed', () => {
    const tokens = { 200: 1, 205: 1 };
    const wire = [openSeaOrder('item', '200'), openSeaOrder('criteria', '205')];
    const orders = wire.map(raw => guard(raw, tokens));
    const data = encode(orders, OS_SELLER);
    const [decoded, resolvers] = decodeFunctionData({ abi: MATCH_ADVANCED_ORDERS_ABI, data: data.slice(0, -8) as Hex }).args;

    expect(data).toBe(openSeaVectors.batch.calldata);
    expect(decoded.map(o => o.parameters.offerer.toLowerCase())).toEqual([openSeaVectors.vectors.item.maker, openSeaVectors.vectors.criteria.maker, OS_SELLER, OS_SELLER]);
    expect(decoded[3]!.parameters.offer[0]!.identifierOrCriteria).toBe(205n);
    expect(resolvers.map(r => [r.orderIndex, r.identifier])).toEqual([[1n, 205n]]);
    expect(routes(data)).toEqual([
      [[[2, 0]], [[0, 0]]],
      [[[0, 0]], [[0, 1]]],
      [[[0, 0]], [[2, 0]]],
      [[[3, 0]], [[1, 0]]],
      [[[1, 0]], [[1, 1]]],
      [[[1, 0]], [[3, 0]]],
    ]);

    const call = buildMatchCall(orders);
    expect(call.orders).toEqual([orders[0]!.order, orders[1]!.order, orders[0]!.mirror, orders[1]!.mirror]);
    const served = matchCallOf(wire, OS_SELLER);
    expect(() => checkMatchCall(served, call, OS_SELLER)).not.toThrow();
    expect(reasonOf(() => checkMatchCall(served, buildMatchCall([...orders].reverse()), OS_SELLER))).toBe('match call');
    expect(reasonOf(() => checkMatchCall(served, call, OS_CONTRACT))).toBe('match recipient');
    expect(reasonOf(() => checkMatchCall(undefined, call, OS_SELLER))).toBe('match call missing');
    expect(reasonOf(() => checkMatchCall({ ...served, fulfillments: [...served.fulfillments].reverse() }, call, OS_SELLER))).toBe('match call');
  });

  type Tamper = [label: string, reason: string, tamper: (order: WireOpenSeaOrder) => void, now?: number, seller?: string, tokens?: Record<string, number>];
  const feeRecipient = openSeaVectors.vectors.item.fulfillment.fulfillment_data.transaction.input_data.advancedOrder.parameters.consideration[1]!.recipient;
  const tampered: Tamper[] = [
    ['a moved counter', 'order hash', (o) => { o.counter = '1'; }],
    ['a raised offer amount', 'order hash', (o) => { o.advancedOrder.parameters.offer[0]!.startAmount = '889000000000000000'; }],
    ['another bidId', 'order hash', (o) => { o.bidId = `opensea-0x${'ab'.repeat(32)}`; }],
    ['a token the seller did not choose', 'token or quantity was not chosen', () => undefined, OS_NOW, OS_SELLER, { 201: 1 }],
    ['two units of a token chosen once', 'token or quantity was not chosen', (o) => { o.quantity = 2; }],
    ['a fee leg paid to the seller', 'fee leg', () => undefined, OS_NOW, feeRecipient],
    ['a zone authorization for another wallet', 'zone authorization', (o) => { o.advancedOrder.extraData = o.advancedOrder.extraData.replace(OS_SELLER.slice(2), 'ab'.repeat(20)); }],
    ['a zone authorization about to run out', 'zone authorization expired', () => undefined, openSeaVectors.vectors.item.expected.extraDataExpiresAt - 20],
    ['an offer that ends within a minute', 'offer window', () => undefined, openSeaVectors.vectors.item.expected.extraDataExpiresAt - 10],
    ['an offer that has not started', 'offer window', () => undefined, 1],
    ['amounts that do not add up', 'amounts', (o) => { o.amounts.sellerNetWei = '1'; }],
    ['a seller order asking more than the net', 'seller order asks more than the offer pays', (o) => {
      const leg = o.mirrorOrder.parameters.consideration[0]!;
      leg.startAmount = (BigInt(leg.startAmount as string) + 1n).toString();
      leg.endAmount = leg.startAmount;
    }],
    ['a seller order for another token', 'seller order item', (o) => { o.mirrorOrder.parameters.offer[0]!.identifierOrCriteria = '201'; }],
    ['a pair without the fee route', 'fulfillment count', (o) => { o.fulfillments.splice(1, 1); }],
    ['an offer without its seller order', 'seller order missing', (o) => { delete (o as Partial<WireOpenSeaOrder>).mirrorOrder; }],
    ['an offer without a signature', 'signature missing', (o) => { delete (o.advancedOrder as Partial<WireOpenSeaOrder['advancedOrder']>).signature; }],
    ['an unknown offer kind', 'offer kind', (o) => { o.kind = 'bundle'; }],
    ['an ERC-1155 flag on an ERC-721 offer', 'nft leg', (o) => { o.erc1155 = true; }],
  ];

  it.each(tampered)('refuses %s', (_label, reason, tamper, now, seller, tokens) => {
    const order = openSeaOrder('item');
    tamper(order);
    expect(reasonOf(() => guard(order, tokens, now, seller as Address | undefined))).toBe(reason);
  });

  it('refuses a criteria proof that does not lead to the signed root and a resolver for another token', () => {
    const badProof = openSeaOrder('criteria');
    badProof.criteriaResolvers[0]!.criteriaProof = [`0x${'1'.repeat(64)}`, ...badProof.criteriaResolvers[0]!.criteriaProof.slice(1)];
    expect(reasonOf(() => guard(badProof))).toBe('criteria proof');

    const otherToken = openSeaOrder('collection');
    otherToken.criteriaResolvers[0]!.identifier = '201';
    expect(reasonOf(() => guard(otherToken))).toBe('resolver target');

    const withProof = openSeaOrder('collection');
    withProof.criteriaResolvers[0]!.criteriaProof = [`0x${'1'.repeat(64)}`];
    expect(reasonOf(() => guard(withProof))).toBe('criteria proof');

    const noResolver = openSeaOrder('collection');
    noResolver.criteriaResolvers = [];
    expect(reasonOf(() => guard(noResolver))).toBe('resolver count');
  });

  it('verifies proofs with the Seaport sorted-pair tree', () => {
    const { criteria } = openSeaVectors.vectors;
    const proof = criteria.fulfillment.fulfillment_data.transaction.input_data.criteriaResolvers[0]!.criteriaProof as Hex[];
    expect(criteriaProofMatches(200n, proof, BigInt(criteria.criteria.root))).toBe(true);
    expect(criteriaProofMatches(205n, openSeaVectors.batch.criteriaProof205 as Hex[], BigInt(criteria.criteria.root))).toBe(true);
    expect(criteriaProofMatches(201n, proof, BigInt(criteria.criteria.root))).toBe(false);
  });

  it('treats data older than a minute, or a zone authorization about to run out, as stale', () => {
    const fetchedAt = OS_NOW * 1000;
    expect(isOpenSeaAcceptStale(fetchedAt, { expiresAt: OS_NOW + 300 }, fetchedAt + 30_000)).toBe(false);
    expect(isOpenSeaAcceptStale(fetchedAt, { expiresAt: OS_NOW + 300 }, fetchedAt + 61_000)).toBe(true);
    expect(isOpenSeaAcceptStale(fetchedAt, { expiresAt: OS_NOW + 50 }, fetchedAt)).toBe(true);
  });
});

describe('parseOrder + buildMatchCall for captured matchAdvancedOrders answers', () => {
  const guardMatch = (name: OpenSeaMatchVectorName, raw: WireOpenSeaOrder = openSeaMatchOrder(name)): GuardedOpenSeaOrder => {
    const vector = openSeaVectors.match.vectors[name];
    const seller = vector.seller as Address;
    return parseOrder(raw, { chainId: vector.chainId, seller, contract: vector.contract, tokens: { [vector.tokenId]: 1 } }, seller, vector.currency as Address, OS_MATCH_NOW);
  };

  it.each(['collection', 'item', 'apechainCollection'] as OpenSeaMatchVectorName[])('reproduces the captured %s match calldata byte for byte', (name) => {
    const vector = openSeaVectors.match.vectors[name];
    const order = guardMatch(name);

    expect(order.orderHash).toBe(vector.orderHash);
    expect(order.sellerNetWei).toBe(BigInt(vector.expected.sellerNetWei));
    expect(order.feeWei).toBe(BigInt(vector.expected.feeWei));
    expect(order.expiresAt).toBe(vector.expected.expiresAt);
    expect(encode([order], vector.seller as Address)).toBe(vector.expected.calldata);
    expect(() => checkMatchCall(matchCallOf([openSeaMatchOrder(name)], vector.seller), buildMatchCall([order]), vector.seller as Address)).not.toThrow();
  });

  const mirrorOf = (order: WireOpenSeaOrder) => order.mirrorOrder.parameters;
  const tampered: Array<[label: string, reason: string, tamper: (order: WireOpenSeaOrder) => void]> = [
    ['a seller order from another wallet', 'seller order', (o) => { mirrorOf(o).offerer = OTHER; }],
    ['a seller order with a zone', 'seller order', (o) => { mirrorOf(o).zone = OTHER; }],
    ['a restricted seller order', 'seller order', (o) => { mirrorOf(o).orderType = 2; }],
    ['a seller order through an unknown conduit', 'seller order conduit', (o) => { mirrorOf(o).conduitKey = `0x${'ab'.repeat(32)}`; }],
    ['a seller order that has run out', 'seller order window', (o) => { mirrorOf(o).endTime = String(OS_MATCH_NOW); }],
    ['a signed seller order', 'seller order fill', (o) => { o.mirrorOrder.signature = '0x1234'; }],
    ['a second item in the seller order', 'seller order item', (o) => {
      const mirror = mirrorOf(o);
      mirror.offer = [...mirror.offer, { ...mirror.offer[0]!, identifierOrCriteria: '1' }];
    }],
    ['another token in the seller order', 'seller order item', (o) => { mirrorOf(o).offer[0]!.identifierOrCriteria = '1'; }],
    ['seller order payment to another address', 'seller order payment', (o) => { mirrorOf(o).consideration[0]!.recipient = OTHER; }],
    ['a seller order asking more than the offer pays', 'seller order asks more than the offer pays', (o) => {
      const leg = mirrorOf(o).consideration[0]!;
      leg.startAmount = (BigInt(leg.startAmount as string) + 1n).toString();
      leg.endAmount = leg.startAmount;
    }],
    ['the seller payment fed from the NFT side', 'fulfillment routing', (o) => { o.fulfillments[2]!.offerComponents = [{ orderIndex: 1, itemIndex: 0 }]; }],
    ['the NFT leg filled from the maker currency', 'fulfillment routing', (o) => { o.fulfillments[0]!.offerComponents = [{ orderIndex: 0, itemIndex: 0 }]; }],
    ['a consideration item covered twice and another left out', 'fulfillment coverage', (o) => { o.fulfillments[2]!.considerationComponents = [{ orderIndex: 0, itemIndex: 1 }]; }],
    ['an uncovered consideration item', 'fulfillment count', (o) => { o.fulfillments.pop(); }],
    ['a merged fulfillment', 'fulfillment shape', (o) => { o.fulfillments[1]!.considerationComponents.push({ orderIndex: 1, itemIndex: 0 }); }],
    ['a route into a third order', 'fulfillment order', (o) => { o.fulfillments[2]!.considerationComponents = [{ orderIndex: 2, itemIndex: 0 }]; }],
  ];

  it.each(tampered)('refuses %s', (_label, reason, tamper) => {
    const order = openSeaMatchOrder('collection');
    tamper(order);
    expect(reasonOf(() => guardMatch('collection', order))).toBe(reason);
  });

  it('accepts a partial-open seller order filled whole, as OpenSea sends for a multi-unit offer', () => {
    const order = openSeaMatchOrder('collection');
    mirrorOf(order).orderType = 1;
    expect(guardMatch('collection', order).mirror.parameters.orderType).toBe(1);
  });
});

describe('assertDistinctFills', () => {
  const fill = (tokenId: number, orderHash: string, orderType: number, numerator: number, denominator: number) => ({
    tokenId: BigInt(tokenId),
    orderHash: orderHash as Hex,
    order: { parameters: { orderType }, numerator: BigInt(numerator), denominator: BigInt(denominator) },
  });

  it('lets a partial multi-unit offer take several tokens up to its whole size', () => {
    expect(() => assertDistinctFills([fill(1, '0xaa', 3, 1, 2), fill(2, '0xaa', 3, 1, 2), fill(3, '0xbb', 2, 1, 1)])).not.toThrow();
  });

  it('refuses a token twice, a full order twice and shares above the whole order', () => {
    expect(reasonOf(() => assertDistinctFills([fill(1, '0xaa', 3, 1, 2), fill(1, '0xbb', 3, 1, 2)]))).toBe('duplicate token or order');
    expect(reasonOf(() => assertDistinctFills([fill(1, '0xaa', 2, 1, 1), fill(2, '0xaa', 2, 1, 1)]))).toBe('duplicate token or order');
    expect(reasonOf(() => assertDistinctFills([fill(1, '0xaa', 3, 1, 2), fill(2, '0xaa', 3, 1, 2), fill(3, '0xaa', 3, 1, 2)]))).toBe('duplicate token or order');
  });

  it('counts the shares per order hash across books: a full open offer fills once, next to other offers', () => {
    expect(() => assertDistinctFills([fill(1, '0xaa', 0, 1, 1), fill(2, '0xbb', 3, 1, 2), fill(3, '0xbb', 3, 1, 2), fill(4, '0xcc', 0, 1, 1)])).not.toThrow();
    expect(reasonOf(() => assertDistinctFills([fill(1, '0xaa', 0, 1, 1), fill(2, '0xbb', 3, 1, 2), fill(3, '0xaa', 0, 1, 1)]))).toBe('duplicate token or order');
    expect(reasonOf(() => assertDistinctFills([fill(1, '0xaa', 1, 2, 3), fill(2, '0xaa', 1, 2, 3)]))).toBe('duplicate token or order');
  });
});

describe('fixture isolation', () => {
  it('no case leaked a mutation into the pinned vectors', () => {
    expect(JSON.stringify(openSeaVectors)).toBe(PRISTINE);
  });
});
