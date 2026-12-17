import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { getOswikiFeeRecipient, OPENSEA_CONDUIT_ADDRESS, SEAPORT_ADDRESS, SIGNED_ZONE_ADDRESS, SIGNED_ZONE_V2_ADDRESS, WRAPPED_NATIVE, ZERO_BYTES32 } from '../src/constants.js';
import { assertOwnListingOrder } from '../src/flows/listing.js';
import { assertOswikiSeaportOrder, type BuyData } from '../src/seaport/fulfill.js';
import { requirementFor, usesSignedZone, type SeaportRequirements } from '../src/seaport/listing.js';
import { assertOswikiSeaportOffer, encodeOfferAccept, type AcceptOfferData } from '../src/seaport/offer.js';
import { buildListingOrder, buildOfferOrder, LISTING_START_SKEW_SECONDS, pickOrderComponents, type OfferKind } from '../src/seaport/order.js';
import { hashOrderComponents, signSeaportOrder } from '../src/seaport/sign.js';
import offerVectors from './fixtures/seaport-offer-zone-v2-vectors.json' with { type: 'json' };
import vectors from './fixtures/seaport-vectors.json' with { type: 'json' };
import zoneVectors from './fixtures/seaport-zone-v2-vectors.json' with { type: 'json' };
import { COLLECTION, confirmIdOf, ETH, harness, listingRequirements, MAINNET_FEE_RECIPIENT, ROYALTY_RECIPIENT, TEST_ADDRESS } from './helpers.js';

type OfferCase = (typeof offerVectors.cases)[number];

const NOW = 1767226000;
const PINNED = zoneVectors.zoneHash;
const ORDER_TYPE = { erc721: 2, erc1155: 3 };
const permit = zoneVectors.cases[0]!;
const BAD_HASHES: Array<[string, string | undefined]> = [['missing', undefined], ['zero', ZERO_BYTES32], ['more than an address', `0x${'ab'.repeat(32)}`]];

const acceptData = (c: OfferCase): AcceptOfferData => ({
  bidId: `oswiki-${c.orderHash}`,
  kind: c.kind,
  to: SEAPORT_ADDRESS,
  value: '0',
  method: c.accept.method,
  amounts: structuredClone(c.accept.amounts),
  approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
  orders: structuredClone(c.accept.orders),
  criteriaResolvers: structuredClone(c.accept.criteriaResolvers),
  fulfillments: structuredClone(c.accept.fulfillments),
  recipient: c.accept.recipient,
}) as unknown as AcceptOfferData;

const acceptExpected = (c: OfferCase) => ({ chainId: c.chainId, bidId: `oswiki-${c.orderHash}`, maker: offerVectors.signer, fulfiller: c.accept.fulfiller, contract: COLLECTION, tokenId: c.accept.tokenId, kind: c.kind as OfferKind, counter: 0n, nowSeconds: NOW });

describe('signed zone V2: what the server may ask for', () => {
  const requirements = (item: Record<string, unknown>) => {
    const base = listingRequirements(1, [{ contract: COLLECTION, tokenId: '1' }]);
    return { ...base, items: [{ ...base.items[0]!, ...item }] } as unknown as SeaportRequirements;
  };

  it('takes V2 with a pinned signer', () => {
    const item = requirementFor(requirements({ zone: SIGNED_ZONE_V2_ADDRESS, zoneHash: PINNED, orderType: ORDER_TYPE }), COLLECTION, '1');
    expect(usesSignedZone(item)).toBe(true);
    expect(item.zoneHash).toBe(PINNED);
  });

  it.each(BAD_HASHES)('refuses V2 with a zoneHash that is %s', (_name, zoneHash) => {
    expect(() => requirementFor(requirements({ zone: SIGNED_ZONE_V2_ADDRESS, zoneHash, orderType: ORDER_TYPE }), COLLECTION, '1')).toThrow(/unexpected zone hash/);
  });

  it('refuses a zoneHash on the first zone or without a zone', () => {
    expect(() => requirementFor(requirements({ zone: SIGNED_ZONE_ADDRESS, zoneHash: PINNED, orderType: ORDER_TYPE }), COLLECTION, '1')).toThrow(/unexpected zone hash/);
    expect(() => requirementFor(requirements({ zoneHash: PINNED }), COLLECTION, '1')).toThrow(/unexpected zone/);
  });
});

describe('signed zone V2: listings', () => {
  const input = { offerer: TEST_ADDRESS, token: COLLECTION, tokenId: '7', isErc1155: false, unitPriceWei: ETH, feeBps: 100, feeRecipient: MAINNET_FEE_RECIPIENT, counter: 0n, durationSeconds: 86400, nowSeconds: NOW } as const;
  const expected = { chainId: 1, offerer: TEST_ADDRESS, contract: COLLECTION, tokenId: '7', quantity: 1n, unitPriceWei: ETH };

  it('pins the signer, and the last check before signing wants exactly that', () => {
    const order = buildListingOrder({ ...input, signedZone: true, zoneHash: PINNED });
    expect([order.zone, order.zoneHash, order.orderType]).toEqual([SIGNED_ZONE_V2_ADDRESS, PINNED, 2]);
    expect(() => assertOwnListingOrder(order, { ...expected, signedZone: true, zoneHash: PINNED })).not.toThrow();
    expect(() => assertOwnListingOrder(order, { ...expected, signedZone: true })).toThrow(/signed zone/);
    expect(() => assertOwnListingOrder({ ...order, zoneHash: ZERO_BYTES32 }, { ...expected, signedZone: true, zoneHash: PINNED })).toThrow(/signed zone/);
    expect(() => buildListingOrder({ ...input, signedZone: true, zoneHash: ZERO_BYTES32 })).toThrow(/zone signer/);
  });

  it('buys a V2 listing with its permission, and refuses one that pins nobody', () => {
    const data = (zoneHash: string): BuyData => ({
      to: SEAPORT_ADDRESS,
      value: ETH.toString(),
      orderData: { parameters: { ...structuredClone(vectors.orders.erc721.parameters), zone: SIGNED_ZONE_V2_ADDRESS, orderType: 2, zoneHash }, signature: vectors.orders.erc721.signature, numerator: 1, denominator: 1, extraData: permit.extraData },
    });
    const guarded = assertOswikiSeaportOrder(data(PINNED), { fulfiller: permit.fulfiller, nowSeconds: permit.expiration - 1 });
    expect([guarded.order.parameters.zone, guarded.order.parameters.zoneHash, guarded.order.extraData]).toEqual([SIGNED_ZONE_V2_ADDRESS, PINNED, permit.extraData]);
    expect(() => assertOswikiSeaportOrder(data(ZERO_BYTES32), { fulfiller: permit.fulfiller })).toThrow(/zone must be 0 or the signed zone/);
  });

  it('goes from the preview to a signed order on V2', async () => {
    const h = harness();
    h.chain.owners.set(`${COLLECTION}:7`, TEST_ADDRESS);
    h.chain.approvals.add(COLLECTION);
    h.chain.conduitBlocked.add(COLLECTION);
    h.api.routes.set('GET /v1/orders/params', () => ({ bounds: { minUnitPriceWei: '1000000000000000' } }));
    h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Koda', royalty: { bps: 500, recipient: ROYALTY_RECIPIENT }, stats: { floorPrice: 0.5, currency: 'ETH' } }));
    h.api.routes.set('GET /v1/sales', () => []);
    h.api.routes.set(`GET /v1/collections/${COLLECTION}/tokens`, () => []);
    h.api.routes.set('GET /v1/listings', () => []);
    h.api.routes.set('POST /v1/listings/requirements', (body) => {
      const requirements = listingRequirements(1, (body as { items: Array<{ contract: string; tokenId: string }> }).items, {}, (ETH / 20n).toString());
      return { ...requirements, items: requirements.items.map(item => ({ ...item, zone: SIGNED_ZONE_V2_ADDRESS, zoneHash: PINNED, orderType: ORDER_TYPE })) };
    });
    h.api.routes.set('POST /v1/orders/asks', body => ({ askId: `oswiki-${(body as { seaport: { orderHash: string } }).seaport.orderHash}`, status: 'active' }));

    const preview = await h.call('preview_listing', { chainId: 1, items: [{ contract: COLLECTION, tokenId: '7', price: '1' }] });
    expect(preview.isError).toBe(false);
    expect(preview.text).toContain(`signed zone ${SIGNED_ZONE_V2_ADDRESS} (order type 2, only with permissions of the zone signer ${zoneVectors.signer})`);
    expect((await h.call('execute', { confirmId: confirmIdOf(preview.text) })).isError).toBe(false);
    const { seaport } = h.api.requests.find(request => request.path === '/v1/orders/asks')!.body as { seaport: { parameters: Record<string, unknown>; orderHash: Hex } };
    const order = pickOrderComponents(seaport.parameters);
    expect([order.zone, order.zoneHash, order.orderType]).toEqual([SIGNED_ZONE_V2_ADDRESS, PINNED, 2]);
    expect(hashOrderComponents(order)).toBe(seaport.orderHash);
  });
});

describe('signed zone V2: offers', () => {
  const cases = offerVectors.cases.map(c => [c.name, c] as const);

  it.each(cases)('%s: built, hashed and signed byte for byte', async (_name, c) => {
    const fixture = pickOrderComponents(c.parameters);
    const order = buildOfferOrder({
      offerer: offerVectors.signer,
      kind: c.kind as OfferKind,
      token: COLLECTION,
      tokenId: c.kind === 'item' ? '1' : null,
      isErc1155: c.name.includes('erc1155'),
      currency: WRAPPED_NATIVE[c.chainId]!,
      amountWei: ETH,
      feeWei: ETH / 100n,
      feeRecipient: getOswikiFeeRecipient(c.chainId),
      royaltyRecipient: '0x000000000000000000000000000000000000dead',
      royaltyWei: ETH / 20n,
      counter: 0n,
      durationSeconds: Number(fixture.endTime - fixture.startTime),
      nowSeconds: Number(fixture.startTime) + LISTING_START_SKEW_SECONDS,
      salt: fixture.salt,
      signedZone: true,
      zoneHash: offerVectors.zoneHash,
    });
    expect(order).toEqual(fixture);
    expect(hashOrderComponents(order)).toBe(c.orderHash);
    expect((await signSeaportOrder(privateKeyToAccount(offerVectors.signerPrivateKey as Hex), order, { chainId: c.chainId })).signature).toBe(c.signature);
  });

  it.each(cases)('%s: accepted with the calldata of the vector', (_name, c) => {
    expect(encodeOfferAccept(assertOswikiSeaportOffer(acceptData(c), acceptExpected(c)))).toBe(c.accept.sentCalldata);
  });

  it('refuses an offer whose zoneHash names no signer', () => {
    const c = offerVectors.cases[0]!;
    const data = acceptData(c) as unknown as { orders: Array<{ parameters: Record<string, unknown> }> };
    data.orders[0]!.parameters.zoneHash = ZERO_BYTES32;
    expect(() => assertOswikiSeaportOffer(data as unknown as AcceptOfferData, acceptExpected(c))).toThrow(/zoneHash must name the zone signer/);
  });
});
