import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  getOswikiFeeRecipient,
  isOswikiFeeRecipient,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  OSWIKI_FEE_COLLECTOR_APECHAIN,
  OSWIKI_FEE_RECIPIENT_APECHAIN,
  SEAPORT_ADDRESS,
  WRAPPED_NATIVE,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} from '../src/constants.js';
import { royaltyLeg } from '../src/flows/accept.js';
import { assertOwnListingOrder } from '../src/flows/listing.js';
import { assertSeaportRequirements } from '../src/seaport/listing.js';
import { assertOfferRequirements, assertOswikiPair, assertOswikiSeaportOffer, type AcceptOfferData, type OfferRequirements } from '../src/seaport/offer.js';
import { buildListingOrder, buildOfferOrder, pickOrderComponents, serializeOrderComponents, type OfferKind, type OrderComponents } from '../src/seaport/order.js';
import { hashOrderComponents, verifySeaportOrderSignature } from '../src/seaport/sign.js';
import { COLLECTION, confirmIdOf, ETH, harness, listingRequirements, MAINNET_FEE_RECIPIENT, OTHER_SELLER, ROYALTY_RECIPIENT, TEST_ADDRESS } from './helpers.js';

const APE = 33139;
const SPLITTER = OSWIKI_FEE_RECIPIENT_APECHAIN.toLowerCase();
const COLLECTOR = OSWIKI_FEE_COLLECTOR_APECHAIN.toLowerCase();
const THIRD = '0x1111111111111111111111111111111111111111';
const NOW = Math.floor(Date.parse('2026-10-10T12:00:00Z') / 1000);
const WAPE = WRAPPED_NATIVE[APE]!;
const FEE = ETH / 100n;
const ROYALTY = ETH / 20n;

type Submitted = { parameters: Record<string, unknown>; signature: Hex; orderHash: Hex };

function withRecipient(order: OrderComponents, leg: number, recipient: string): OrderComponents {
  return { ...order, consideration: order.consideration.map((item, i) => (i === leg ? { ...item, recipient: recipient as Hex } : item)) };
}

function payingSplitter(order: OrderComponents): OrderComponents {
  return { ...order, salt: 0n, consideration: order.consideration.map(item => (item.recipient === COLLECTOR ? { ...item, recipient: SPLITTER as Hex } : item)) };
}

describe('isOswikiFeeRecipient', () => {
  it('knows both ApeChain addresses in any case, and the one Ethereum address', () => {
    for (const address of [OSWIKI_FEE_RECIPIENT_APECHAIN, SPLITTER, OSWIKI_FEE_COLLECTOR_APECHAIN, COLLECTOR]) {
      expect(isOswikiFeeRecipient(APE, address)).toBe(true);
      expect(isOswikiFeeRecipient(1, address)).toBe(false);
    }
    expect(isOswikiFeeRecipient(1, MAINNET_FEE_RECIPIENT)).toBe(true);
    expect(isOswikiFeeRecipient(APE, MAINNET_FEE_RECIPIENT)).toBe(false);
    expect(getOswikiFeeRecipient(APE).toLowerCase()).toBe(SPLITTER);
  });

  it.each([THIRD, ZERO_ADDRESS, '', undefined, null, 7])('refuses %s', (address) => {
    expect(isOswikiFeeRecipient(1, address)).toBe(false);
    expect(isOswikiFeeRecipient(APE, address)).toBe(false);
    expect(isOswikiFeeRecipient(5, address)).toBe(false);
  });
});

describe('listing: the fee recipient the API names', () => {
  const requirements = (feeRecipient: unknown, chainId = APE) => listingRequirements(chainId, [{ contract: COLLECTION, tokenId: '7' }], { feeRecipient });

  it('passes either ApeChain address and refuses any other', () => {
    for (const address of [SPLITTER, COLLECTOR, OSWIKI_FEE_COLLECTOR_APECHAIN]) expect(() => assertSeaportRequirements(requirements(address), APE, 1)).not.toThrow();
    for (const address of [THIRD, MAINNET_FEE_RECIPIENT, undefined, 7]) expect(() => assertSeaportRequirements(requirements(address), APE, 1)).toThrow(/unexpected fee recipient/);
    expect(() => assertSeaportRequirements(requirements(COLLECTOR, 1), 1, 1)).toThrow(/unexpected fee recipient/);
  });

  const order = (feeRecipient: string) => buildListingOrder({ offerer: TEST_ADDRESS, token: COLLECTION, tokenId: '7', isErc1155: false, unitPriceWei: ETH, feeBps: 100, feeRecipient, royaltyRecipient: ROYALTY_RECIPIENT, royaltyWei: ROYALTY, counter: 0n, durationSeconds: 86400, nowSeconds: NOW });
  const expected = { chainId: APE, offerer: TEST_ADDRESS, contract: COLLECTION, tokenId: '7', quantity: 1n, unitPriceWei: ETH };

  it('the last check holds the fee leg to exactly the named address', () => {
    expect(() => assertOwnListingOrder(order(SPLITTER), expected)).not.toThrow();
    expect(() => assertOwnListingOrder(order(SPLITTER), { ...expected, feeRecipient: OSWIKI_FEE_RECIPIENT_APECHAIN })).not.toThrow();
    expect(() => assertOwnListingOrder(order(COLLECTOR), { ...expected, feeRecipient: OSWIKI_FEE_COLLECTOR_APECHAIN })).not.toThrow();
    expect(() => assertOwnListingOrder(order(COLLECTOR), expected)).toThrow(/fee leg must be/);
    expect(() => assertOwnListingOrder(order(SPLITTER), { ...expected, feeRecipient: COLLECTOR })).toThrow(/fee leg must be/);
    expect(() => assertOwnListingOrder(order(THIRD), { ...expected, feeRecipient: THIRD })).toThrow(/unexpected fee recipient/);
    expect(() => assertOwnListingOrder(order(COLLECTOR), { ...expected, chainId: 1, feeRecipient: COLLECTOR })).toThrow(/unexpected fee recipient/);
  });

  it.each([[SPLITTER, COLLECTOR], [COLLECTOR, SPLITTER], [COLLECTOR, COLLECTOR]])('refuses fee leg %s with a second leg to %s', (first, second) => {
    expect(() => assertOwnListingOrder(withRecipient(order(first), 2, second), { ...expected, feeRecipient: first })).toThrow(/fee leg out of place/);
  });

  async function listThrough(feeRecipient: string, tokenIds: string[], chainId = APE) {
    const h = harness();
    h.chain.approvals.add(COLLECTION);
    for (const tokenId of tokenIds) h.chain.owners.set(`${COLLECTION}:${tokenId}`, TEST_ADDRESS);
    h.api.routes.set('GET /v1/orders/params', () => ({ bounds: { minUnitPriceWei: '1000000000000000' } }));
    h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Koda', royalty: { bps: 500, recipient: ROYALTY_RECIPIENT }, stats: { floorPrice: 0.5, currency: 'APE' } }));
    h.api.routes.set('GET /v1/sales', () => []);
    h.api.routes.set(`GET /v1/collections/${COLLECTION}/tokens`, () => []);
    h.api.routes.set('GET /v1/listings', () => []);
    h.api.routes.set('POST /v1/listings/requirements', body => listingRequirements(chainId, (body as { items: Array<{ contract: string; tokenId: string }> }).items, { feeRecipient }, ROYALTY.toString()));
    h.api.routes.set('POST /v1/orders/asks', body => ({ askId: `oswiki-${(body as { seaport: Submitted }).seaport.orderHash}`, status: 'active' }));
    h.api.routes.set('POST /v1/orders/asks/bulk', () => ({ results: tokenIds.map(() => ({ success: true })), created: tokenIds.length, failed: 0 }));
    const preview = await h.call('preview_listing', { chainId, items: tokenIds.map(tokenId => ({ contract: COLLECTION, tokenId, price: '1' })) });
    if (preview.isError) return { preview: preview.text, submitted: [] as Submitted[] };
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError, result.text).toBe(false);
    const bodies = h.api.requests.filter(request => request.method === 'POST' && request.path.startsWith('/v1/orders/asks')).map(request => request.body);
    return { preview: preview.text, submitted: findSubmitted(bodies) };
  }

  it.each([[['7']], [['7', '8']]])('signs %j for the collector, otherwise identical to the splitter', async (tokenIds) => {
    const [splitter, collector] = [await listThrough(OSWIKI_FEE_RECIPIENT_APECHAIN, tokenIds), await listThrough(OSWIKI_FEE_COLLECTOR_APECHAIN, tokenIds)];
    await expectSameButRecipient(splitter.submitted, collector.submitted, tokenIds.length);
    expect(withoutConfirmId(collector.preview)).toBe(withoutConfirmId(splitter.preview));
  });

  it('signs nothing for a third address, nor for the collector on Ethereum', async () => {
    expect((await listThrough(THIRD, ['7'])).preview).toMatch(/unexpected fee recipient/);
    expect((await listThrough(COLLECTOR, ['7'], 1)).preview).toMatch(/unexpected fee recipient/);
  });
});

function withoutConfirmId(text: string): string {
  return text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID');
}

function findSubmitted(value: unknown): Submitted[] {
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  if (record.parameters && record.signature && record.orderHash) return [record as Submitted];
  return Object.values(record).flatMap(findSubmitted);
}

async function expectSameButRecipient(splitter: Submitted[], collector: Submitted[], count: number): Promise<void> {
  expect([splitter.length, collector.length]).toEqual([count, count]);
  for (const [i, entry] of collector.entries()) {
    const order = pickOrderComponents(entry.parameters);
    const before = pickOrderComponents(splitter[i]!.parameters);
    expect(before.consideration[1]!.recipient).toBe(SPLITTER);
    expect(order.consideration[1]!.recipient).toBe(COLLECTOR);
    expect(payingSplitter(order)).toEqual({ ...before, salt: 0n });
    expect(hashOrderComponents(order)).toBe(entry.orderHash);
    await expect(verifySeaportOrderSignature({ chainId: APE, offerer: TEST_ADDRESS, orderHash: entry.orderHash, signature: entry.signature })).resolves.toBe(true);
  }
}

function offerRequirements(feeRecipient: unknown, item: { kind: OfferKind; tokenId: string | null; quantity: number }, options: { chainId?: number; royaltyRecipient?: string } = {}): OfferRequirements {
  return {
    seaport: SEAPORT_ADDRESS,
    conduitKey: ZERO_BYTES32,
    sellerConduitKey: OPENSEA_CONDUIT_KEY,
    currency: { address: WRAPPED_NATIVE[options.chainId ?? APE]!, symbol: 'WAPE', decimals: 18 },
    feeRecipient: feeRecipient as string,
    feeBps: 100,
    balanceWei: '0',
    allowanceWei: '0',
    openOffersWei: '0',
    requiredAllowanceWei: (ETH * BigInt(item.quantity)).toString(),
    items: [{ contract: COLLECTION, tokenId: item.tokenId, kind: item.kind, isErc1155: false, blocked: false, reason: null, feeWei: FEE.toString(), royaltyRecipient: options.royaltyRecipient ?? ROYALTY_RECIPIENT, royaltyWei: ROYALTY.toString(), sellerNetWei: (ETH - FEE - ROYALTY).toString() }],
  };
}

describe('offer: the fee recipient the API names', () => {
  const check = (feeRecipient: unknown, chainId = APE) => assertOfferRequirements(
    offerRequirements(feeRecipient, { kind: 'item', tokenId: '1', quantity: 1 }, { chainId }),
    { chainId, maker: TEST_ADDRESS, items: [{ kind: 'item', contract: COLLECTION, tokenId: '1', amountWei: ETH, quantity: 1 }] },
  );

  it('hands on the checked address and refuses any other', () => {
    expect(check(OSWIKI_FEE_RECIPIENT_APECHAIN).feeRecipient).toBe(SPLITTER);
    expect(check(OSWIKI_FEE_COLLECTOR_APECHAIN).feeRecipient).toBe(COLLECTOR);
    for (const address of [THIRD, MAINNET_FEE_RECIPIENT, undefined, 7]) expect(() => check(address)).toThrow(/unexpected fee recipient/);
    expect(() => check(COLLECTOR, 1)).toThrow(/unexpected fee recipient/);
  });

  async function offerThrough(feeRecipient: string, target: { tokenId?: string; quantity?: number }, options: { chainId?: number; royaltyRecipient?: string } = {}) {
    const chainId = options.chainId ?? APE;
    const h = harness();
    h.chain.wrappedBalance = 10n * ETH;
    h.api.routes.set('POST /v1/bids/requirements', (body) => {
      const item = (body as { items: Array<{ kind: OfferKind; tokenId: string | null; quantity: number }> }).items[0]!;
      return offerRequirements(feeRecipient, item, options);
    });
    h.api.routes.set('POST /v1/orders/bids', body => ({ bidId: `oswiki-${(body as { seaport: Submitted }).seaport.orderHash}` }));
    h.api.routes.set('POST /v1/orders/bids/bulk', body => ({ results: (body as { offers: unknown[] }).offers.map(() => ({ success: true })), created: (body as { offers: unknown[] }).offers.length, failed: 0 }));
    const preview = await h.call('preview_offer', { chainId, contract: COLLECTION, price: '1', ...target });
    if (preview.isError) return { preview: preview.text, submitted: [] as Submitted[] };
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError, result.text).toBe(false);
    return { preview: preview.text, submitted: findSubmitted(h.api.requests.filter(request => request.path.startsWith('/v1/orders/bids')).map(request => request.body)) };
  }

  it.each([
    ['an item offer', { tokenId: '1' }, 1],
    ['a collection offer', {}, 1],
    ['a bulk of collection offers', { quantity: 3 }, 3],
  ])('signs %s for the collector, otherwise identical to the splitter', async (_name, target, count) => {
    const [splitter, collector] = [await offerThrough(OSWIKI_FEE_RECIPIENT_APECHAIN, target), await offerThrough(OSWIKI_FEE_COLLECTOR_APECHAIN, target)];
    await expectSameButRecipient(splitter.submitted, collector.submitted, count);
    expect(withoutConfirmId(collector.preview)).toBe(withoutConfirmId(splitter.preview));
  });

  it('signs nothing for a third address, the collector on Ethereum, or a royalty to the other fee address', async () => {
    expect((await offerThrough(THIRD, { tokenId: '1' })).preview).toMatch(/unexpected fee recipient/);
    expect((await offerThrough(COLLECTOR, { tokenId: '1' }, { chainId: 1 })).preview).toMatch(/unexpected fee recipient/);
    expect((await offerThrough(COLLECTOR, { tokenId: '1' }, { royaltyRecipient: SPLITTER })).preview).toMatch(/fee leg out of place/);
    expect((await offerThrough(SPLITTER, { tokenId: '1' }, { royaltyRecipient: COLLECTOR })).preview).toMatch(/fee leg out of place/);
  });
});

describe('accepting an existing offer', () => {
  const SIGNATURE = `0x${'11'.repeat(65)}`;
  const amounts = { offerWei: ETH.toString(), feeWei: FEE.toString(), royaltyWei: ROYALTY.toString(), sellerNetWei: (ETH - FEE - ROYALTY).toString() };
  const bid = (kind: OfferKind, feeRecipient: string, chainId = APE) => buildOfferOrder({ offerer: OTHER_SELLER, kind, token: COLLECTION, tokenId: kind === 'item' ? '1' : null, isErc1155: false, currency: WRAPPED_NATIVE[chainId]!, amountWei: ETH, feeWei: FEE, feeRecipient, royaltyRecipient: ROYALTY_RECIPIENT, royaltyWei: ROYALTY, counter: 0n, durationSeconds: 86400, nowSeconds: NOW, salt: 1n });

  function acceptItem(order: OrderComponents, chainId = APE) {
    const bidId = `oswiki-${hashOrderComponents(order)}`;
    const [nft, ...legs] = order.consideration;
    const data: AcceptOfferData = {
      bidId,
      kind: 'item',
      to: SEAPORT_ADDRESS,
      value: '0',
      method: 'fulfillBasicOrder_efficient_6GL6yc',
      amounts,
      approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
      basicOrderParameters: {
        considerationToken: nft!.token,
        considerationIdentifier: '1',
        considerationAmount: '1',
        offerer: order.offerer,
        zone: order.zone,
        offerToken: order.offer[0]!.token,
        offerIdentifier: '0',
        offerAmount: ETH.toString(),
        basicOrderType: 16,
        startTime: order.startTime.toString(),
        endTime: order.endTime.toString(),
        zoneHash: order.zoneHash,
        salt: order.salt.toString(),
        offererConduitKey: order.conduitKey,
        fulfillerConduitKey: OPENSEA_CONDUIT_KEY,
        totalOriginalAdditionalRecipients: legs.length,
        additionalRecipients: legs.map(leg => ({ amount: leg.startAmount.toString(), recipient: leg.recipient })),
        signature: SIGNATURE,
      },
    };
    return assertOswikiSeaportOffer(data, { chainId, bidId, maker: OTHER_SELLER, fulfiller: TEST_ADDRESS, contract: COLLECTION, tokenId: '1', kind: 'item', counter: 0n, nowSeconds: NOW });
  }

  function acceptPair(order: OrderComponents) {
    const seller = (amount: bigint) => ({ itemType: 1, token: WAPE, identifierOrCriteria: '0', startAmount: amount.toString(), endAmount: amount.toString(), recipient: TEST_ADDRESS });
    const mirror = {
      ...serializeOrderComponents(order),
      offerer: TEST_ADDRESS,
      offer: [{ itemType: 2, token: COLLECTION, identifierOrCriteria: '1', startAmount: '1', endAmount: '1' }],
      consideration: [seller(ETH - FEE - ROYALTY)],
      conduitKey: OPENSEA_CONDUIT_KEY,
      totalOriginalConsiderationItems: 1,
    };
    const part = (orderIndex: number, itemIndex: number) => [{ orderIndex, itemIndex }];
    const link = (from: [number, number], to: [number, number]) => ({ offerComponents: part(...from), considerationComponents: part(...to) });
    const advanced = (parameters: unknown, signature: string) => ({ parameters, numerator: 1, denominator: 1, signature, extraData: '0x' });
    return assertOswikiPair({
      bidId: `oswiki-${hashOrderComponents(order)}`,
      kind: 'collection',
      advancedOrder: advanced(serializeOrderComponents(order), SIGNATURE),
      mirrorOrder: advanced(mirror, '0x'),
      criteriaResolvers: [{ orderIndex: 0, side: 1, index: 0, identifier: '1', criteriaProof: [] }],
      fulfillments: [link([1, 0], [0, 0]), link([0, 0], [1, 0]), link([0, 0], [0, 1]), link([0, 0], [0, 2])],
      amounts,
    }, { chainId: APE, maker: OTHER_SELLER, fulfiller: TEST_ADDRESS, contract: COLLECTION, tokenId: '1', counter: 0n, nowSeconds: NOW });
  }

  const routes = [
    ['basic route', (feeRecipient: string) => bid('item', feeRecipient), acceptItem],
    ['match pair', (feeRecipient: string) => bid('collection', feeRecipient), acceptPair],
  ] as const;

  it.each(routes)('%s: takes the fee leg to either address, with the same amounts', (_name, order, accept) => {
    const [splitter, collector] = [accept(order(SPLITTER)), accept(order(COLLECTOR))];
    expect(collector.amounts).toEqual(splitter.amounts);
    expect(collector.amounts).toEqual({ offerWei: ETH, feeWei: FEE, royaltyWei: ROYALTY, sellerNetWei: ETH - FEE - ROYALTY });
  });

  it.each(routes)('%s: refuses a fee leg to a third address', (_name, order, accept) => {
    expect(() => accept(order(THIRD))).toThrow(/unexpected payment recipient/);
    expect(() => accept(order(MAINNET_FEE_RECIPIENT))).toThrow(/unexpected payment recipient/);
  });

  it.each(routes)('%s: refuses an order that pays both addresses, in either order', (_name, order, accept) => {
    expect(() => accept(withRecipient(order(SPLITTER), 2, COLLECTOR))).toThrow(/fee leg out of place/);
    expect(() => accept(withRecipient(order(COLLECTOR), 2, SPLITTER))).toThrow(/fee leg out of place/);
    expect(() => accept(withRecipient(order(COLLECTOR), 2, COLLECTOR))).toThrow(/fee leg out of place/);
  });

  it('refuses the royalty leg before the collector fee leg, and the collector on Ethereum', () => {
    const order = bid('item', COLLECTOR);
    const [nft, fee, royalty] = order.consideration;
    expect(() => acceptItem({ ...order, consideration: [nft!, royalty!, fee!] })).toThrow(/fee leg out of place/);
    expect(() => acceptItem(bid('item', COLLECTOR, 1), 1)).toThrow(/unexpected payment recipient/);
  });

  it('never takes the collector fee leg for the royalty', () => {
    const order = bid('item', COLLECTOR);
    expect(royaltyLeg(order.consideration, APE)).toEqual({ recipient: ROYALTY_RECIPIENT, wei: ROYALTY });
    expect(royaltyLeg(order.consideration.slice(0, 2), APE)).toEqual({ recipient: null, wei: 0n });
  });
});
