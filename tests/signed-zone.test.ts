import { decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { FULFILL_ADVANCED_ORDER_ABI } from '../src/abi.js';
import { getOswikiFeeRecipient, SEAPORT_ADDRESS, SIGNED_ZONE_ADDRESS, ZERO_ADDRESS, ZERO_BYTES32 } from '../src/constants.js';
import { assertOwnListingOrder } from '../src/flows/listing.js';
import { assertOswikiSeaportOrder, type BuyData } from '../src/seaport/fulfill.js';
import { ListingRequirementsError, requirementFor, usesSignedZone, type SeaportRequirements } from '../src/seaport/listing.js';
import { buildListingOrder, LISTING_START_SKEW_SECONDS, pickOrderComponents, serializeOrderComponents } from '../src/seaport/order.js';
import { hashOrderComponents, verifySeaportOrderSignature } from '../src/seaport/sign.js';
import vectors from './fixtures/seaport-vectors.json' with { type: 'json' };
import zoneVectors from './fixtures/seaport-zone-vectors.json' with { type: 'json' };
import { COLLECTION, confirmIdOf, ETH, flat, harness, listingRequirements, MAINNET_FEE_RECIPIENT, OTHER_SELLER, ROYALTY_RECIPIENT, TEST_ADDRESS, type Harness } from './helpers.js';

const ZONE_ORDER_TYPE = { erc721: 2, erc1155: 3 };
const permit721 = zoneVectors.cases[0]!;
const permit721OtherBuyer = zoneVectors.cases[1]!;
const permit1155 = zoneVectors.cases.find(entry => entry.substandard === 9)!;

describe('signed zone fixtures', () => {
  it('bind the first ERC-721 permission to the test wallet and the other to another buyer', () => {
    expect(zoneVectors.zone).toBe(SIGNED_ZONE_ADDRESS);
    expect(permit721.fulfiller).toBe(TEST_ADDRESS);
    expect(permit721OtherBuyer.fulfiller).not.toBe(TEST_ADDRESS);
  });
});

describe('requirementFor with the signed zone', () => {
  const requirements = (item: Record<string, unknown> = {}) => {
    const base = listingRequirements(1, [{ contract: COLLECTION, tokenId: '1' }]);
    return { ...base, items: [{ ...base.items[0]!, ...item }] } as unknown as SeaportRequirements;
  };

  it('takes only the signed zone with order types 2 and 3', () => {
    const item = requirementFor(requirements({ zone: SIGNED_ZONE_ADDRESS.toUpperCase().replace('0X', '0x'), orderType: ZONE_ORDER_TYPE }), COLLECTION, '1');
    expect(usesSignedZone(item)).toBe(true);
    expect(usesSignedZone(requirementFor(requirements(), COLLECTION, '1'))).toBe(false);
  });

  it.each([
    ['another zone', { zone: '0x000056f7000000ece9003ca63978907a00ffd100', orderType: ZONE_ORDER_TYPE }, /unexpected zone/],
    ['the zero zone with order types', { zone: ZERO_ADDRESS, orderType: ZONE_ORDER_TYPE }, /unexpected zone/],
    ['open order types', { zone: SIGNED_ZONE_ADDRESS, orderType: { erc721: 0, erc1155: 1 } }, /unexpected order type/],
    ['swapped order types', { zone: SIGNED_ZONE_ADDRESS, orderType: { erc721: 3, erc1155: 2 } }, /unexpected order type/],
    ['the zone without order types', { zone: SIGNED_ZONE_ADDRESS }, /unexpected order type/],
    ['order types without the zone', { orderType: ZONE_ORDER_TYPE }, /unexpected zone/],
  ])('refuses %s', (_name, item, message) => {
    expect(() => requirementFor(requirements(item), COLLECTION, '1')).toThrow(ListingRequirementsError);
    expect(() => requirementFor(requirements(item), COLLECTION, '1')).toThrow(message);
  });
});

describe('buildListingOrder with the signed zone', () => {
  const VECTOR_START = Number(pickOrderComponents(vectors.orders.erc721.parameters).startTime);
  const input = (isErc1155: boolean, signedZone?: boolean) => {
    const vector = isErc1155 ? vectors.orders.erc1155 : vectors.orders.erc721;
    const fixture = pickOrderComponents(vector.parameters);
    const quantity = isErc1155 ? 5n : 1n;
    return {
      offerer: vectors.signer.address,
      token: fixture.offer[0]!.token,
      tokenId: '1',
      isErc1155,
      quantity,
      unitPriceWei: ETH / quantity,
      feeBps: 100,
      feeRecipient: getOswikiFeeRecipient(1),
      royaltyRecipient: '0x000000000000000000000000000000000000dead',
      royaltyWei: 5n * 10n ** 16n,
      counter: 0n,
      durationSeconds: Number(fixture.endTime - fixture.startTime),
      nowSeconds: VECTOR_START + LISTING_START_SKEW_SECONDS,
      salt: fixture.salt,
      ...(signedZone === undefined ? {} : { signedZone }),
    };
  };

  it('names the zone with FULL_RESTRICTED for ERC-721 and PARTIAL_RESTRICTED for ERC-1155, zoneHash zero, all else as the plain vector', () => {
    const erc721 = buildListingOrder(input(false, true));
    const erc1155 = buildListingOrder(input(true, true));
    expect(serializeOrderComponents(erc721)).toEqual({ ...serializeOrderComponents(pickOrderComponents(vectors.orders.erc721.parameters)), zone: SIGNED_ZONE_ADDRESS, orderType: 2 });
    expect(serializeOrderComponents(erc1155)).toEqual({ ...serializeOrderComponents(pickOrderComponents(vectors.orders.erc1155.parameters)), zone: SIGNED_ZONE_ADDRESS, orderType: 3 });
    expect(erc721.zoneHash).toBe(ZERO_BYTES32);
    expect(hashOrderComponents(erc721)).not.toBe(vectors.orders.erc721.orderHash);
  });

  it('stays the plain vector byte for byte when the zone is off or not given', () => {
    expect(hashOrderComponents(buildListingOrder(input(false, false)))).toBe(vectors.orders.erc721.orderHash);
    expect(hashOrderComponents(buildListingOrder(input(false)))).toBe(vectors.orders.erc721.orderHash);
    expect(hashOrderComponents(buildListingOrder(input(true, false)))).toBe(vectors.orders.erc1155.orderHash);
  });
});

describe('own listing check with the signed zone', () => {
  const order = (signedZone: boolean, isErc1155 = false) => buildListingOrder({ offerer: TEST_ADDRESS, token: COLLECTION, tokenId: '7', isErc1155, quantity: isErc1155 ? 2n : 1n, unitPriceWei: ETH, feeBps: 100, feeRecipient: MAINNET_FEE_RECIPIENT, royaltyRecipient: ROYALTY_RECIPIENT, royaltyWei: ETH / 20n, counter: 0n, durationSeconds: 86400, signedZone });
  const expected = (signedZone: boolean, isErc1155 = false) => ({ chainId: 1, offerer: TEST_ADDRESS, contract: COLLECTION, tokenId: '7', quantity: isErc1155 ? 2n : 1n, unitPriceWei: ETH, signedZone });

  it('passes a zone order only when the zone is expected, and a plain one only when it is not', () => {
    expect(() => assertOwnListingOrder(order(true), expected(true))).not.toThrow();
    expect(() => assertOwnListingOrder(order(true, true), expected(true, true))).not.toThrow();
    expect(() => assertOwnListingOrder(order(false), expected(false))).not.toThrow();
    expect(() => assertOwnListingOrder(order(true), expected(false))).toThrow(/zone must be 0/);
    expect(() => assertOwnListingOrder(order(false), expected(true))).toThrow(/signed zone/);
  });

  it('refuses another zone, a zoneHash and a wrong order type', () => {
    expect(() => assertOwnListingOrder({ ...order(true), zone: '0x000056f7000000ece9003ca63978907a00ffd100' }, expected(true))).toThrow(/signed zone/);
    expect(() => assertOwnListingOrder({ ...order(true), zoneHash: `0x${'01'.repeat(32)}` as Hex }, expected(true))).toThrow(/signed zone/);
    expect(() => assertOwnListingOrder({ ...order(true), orderType: 0 }, expected(true))).toThrow(/order type/);
    expect(() => assertOwnListingOrder({ ...order(true), orderType: 3 }, expected(true))).toThrow(/order type/);
    expect(() => assertOwnListingOrder({ ...order(true, true), orderType: 2 }, expected(true, true))).toThrow(/order type/);
    expect(() => assertOwnListingOrder({ ...order(false), orderType: 2 }, expected(false))).toThrow(/order type/);
  });
});

describe('buy guard with the signed zone', () => {
  const zoned = (extraData: string, parameters: Record<string, unknown> = {}): BuyData => ({
    to: SEAPORT_ADDRESS,
    value: '1000000000000000000',
    orderData: { parameters: { ...structuredClone(vectors.orders.erc721.parameters), zone: SIGNED_ZONE_ADDRESS, orderType: 2, ...parameters }, signature: vectors.orders.erc721.signature, numerator: 1, denominator: 1, extraData },
  });
  const zoned1155 = (extraData: string, orderType = 3): BuyData => ({
    to: SEAPORT_ADDRESS,
    value: '400000000000000000',
    orderData: { parameters: { ...structuredClone(vectors.orders.erc1155.parameters), zone: SIGNED_ZONE_ADDRESS, orderType }, signature: vectors.orders.erc1155.signature, numerator: 2, denominator: 5, extraData },
  });

  it('accepts a zone listing whose permission names the sending wallet', () => {
    const guarded = assertOswikiSeaportOrder(zoned(permit721.extraData), { fulfiller: TEST_ADDRESS.toUpperCase().replace('0X', '0x') });
    expect(guarded.order.extraData).toBe(permit721.extraData);
    expect(guarded.value).toBe(ETH);
  });

  it('accepts an ERC-1155 zone listing with the 1155 permission and a fraction', () => {
    const guarded = assertOswikiSeaportOrder(zoned1155(permit1155.extraData), { fulfiller: permit1155.fulfiller });
    expect(guarded.value).toBe(4n * 10n ** 17n);
  });

  it.each([
    ['a permission for another wallet', () => zoned(permit721OtherBuyer.extraData), TEST_ADDRESS, /not for this wallet/],
    ['no sending wallet to check against', () => zoned(permit721.extraData), undefined, /not for this wallet/],
    ['no permission', () => zoned('0x'), TEST_ADDRESS, /wrong shape/],
    ['a permission with a trailing byte', () => zoned(`${permit721.extraData}00`), TEST_ADDRESS, /wrong shape/],
    ['a permission one byte short', () => zoned(permit721.extraData.slice(0, -2)), TEST_ADDRESS, /wrong shape/],
    ['another SIP-6 version', () => zoned(`0x01${permit721.extraData.slice(4)}`), TEST_ADDRESS, /wrong shape/],
    ['another substandard', () => zoned(permit721.extraData.replace(/08(0{64}[0-9a-f]{40})$/, '07$1')), TEST_ADDRESS, /wrong shape/],
    ['a nonzero identifier in the context', () => zoned(permit721.extraData.replace(/080{64}/, `08${'0'.repeat(63)}1`)), TEST_ADDRESS, /wrong shape/],
    ['the ERC-1155 permission on an ERC-721', () => zoned(permit1155.extraData), permit1155.fulfiller, /wrong token standard/],
    ['the ERC-721 permission on an ERC-1155', () => zoned1155(permit721.extraData), TEST_ADDRESS, /wrong token standard/],
    ['the zone with FULL_OPEN', () => zoned(permit721.extraData, { orderType: 0 }), TEST_ADDRESS, /FULL_RESTRICTED or PARTIAL_RESTRICTED/],
    ['the zone with PARTIAL_RESTRICTED on an ERC-721', () => zoned(permit721.extraData, { orderType: 3 }), TEST_ADDRESS, /token standard/],
    ['the zone with FULL_RESTRICTED on an ERC-1155 fraction', () => zoned1155(permit1155.extraData, 2), permit1155.fulfiller, /token standard/],
    ['OpenSea\'s signed zone', () => zoned(permit721.extraData, { zone: '0x000056f7000000ece9003ca63978907a00ffd100' }), TEST_ADDRESS, /zone must be 0 or the signed zone/],
    ['a zoneHash', () => zoned(permit721.extraData, { zoneHash: `0x${'01'.repeat(32)}` }), TEST_ADDRESS, /zone must be 0 or the signed zone/],
  ])('refuses %s', (_name, data, fulfiller, message) => {
    expect(() => assertOswikiSeaportOrder(data(), { fulfiller })).toThrow(message);
  });

  it('refuses a plain order with a restricted order type or with extraData', () => {
    const plain = (orderType: number, extraData = '0x'): BuyData => ({ ...zoned(extraData, { zone: ZERO_ADDRESS, orderType }) });
    expect(() => assertOswikiSeaportOrder(plain(0), { fulfiller: TEST_ADDRESS })).not.toThrow();
    expect(() => assertOswikiSeaportOrder(plain(2), { fulfiller: TEST_ADDRESS })).toThrow(/FULL_OPEN or PARTIAL_OPEN/);
    expect(() => assertOswikiSeaportOrder(plain(1), { fulfiller: TEST_ADDRESS })).toThrow(/token standard/);
    expect(() => assertOswikiSeaportOrder(plain(0, permit721.extraData), { fulfiller: TEST_ADDRESS })).toThrow(/carry no extraData/);
  });
});

function setupZoneListing(h: Harness, zone: boolean) {
  h.chain.owners.set(`${COLLECTION}:7`, TEST_ADDRESS);
  h.chain.approvals.add(COLLECTION);
  h.chain.conduitBlocked.add(COLLECTION);
  h.api.routes.set('GET /v1/orders/params', () => ({ bounds: { minUnitPriceWei: '1000000000000000' } }));
  h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Koda', royalty: { bps: 500, recipient: ROYALTY_RECIPIENT }, stats: { floorPrice: 0.5, currency: 'ETH' } }));
  h.api.routes.set('GET /v1/sales', () => []);
  h.api.routes.set(`GET /v1/collections/${COLLECTION}/tokens`, () => []);
  h.api.routes.set('GET /v1/listings', () => []);
  h.api.routes.set('POST /v1/listings/requirements', (body) => {
    const items = (body as { items: Array<{ contract: string; tokenId: string; unitPriceWei: string }> }).items;
    const requirements = listingRequirements(1, items, {}, (BigInt(items[0]!.unitPriceWei) / 20n).toString());
    return zone ? { ...requirements, items: requirements.items.map(item => ({ ...item, zone: SIGNED_ZONE_ADDRESS, orderType: ZONE_ORDER_TYPE })) } : requirements;
  });
  h.api.routes.set('POST /v1/orders/asks', body => ({ askId: `oswiki-${(body as { seaport: { orderHash: string } }).seaport.orderHash}`, status: 'active' }));
}

describe('preview_listing + execute through the signed zone', () => {
  it('signs a zone order for a collection that blocks the bare conduit and says so on the card', async () => {
    const h = harness();
    setupZoneListing(h, true);
    const preview = await h.call('preview_listing', { chainId: 1, items: [{ contract: COLLECTION, tokenId: '7', price: '1' }] });
    expect(preview.isError).toBe(false);
    expect(flat(preview.text)).toContain('Listed through Yuga\'s signed zone (this collection requires it)');
    expect(preview.text).toContain(`signed zone ${SIGNED_ZONE_ADDRESS}`);

    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    const submit = h.api.requests.find(request => request.path === '/v1/orders/asks')!;
    const seaport = (submit.body as { seaport: { parameters: Record<string, unknown>; signature: Hex; orderHash: Hex } }).seaport;
    const order = pickOrderComponents(seaport.parameters);
    expect([order.zone, order.orderType, order.zoneHash]).toEqual([SIGNED_ZONE_ADDRESS, 2, ZERO_BYTES32]);
    expect(hashOrderComponents(order)).toBe(seaport.orderHash);
    await expect(verifySeaportOrderSignature({ chainId: 1, offerer: TEST_ADDRESS, orderHash: seaport.orderHash, signature: seaport.signature })).resolves.toBe(true);
  });

  it('still refuses a plain collection whose conduit is blocked, and shows no zone line for a plain one', async () => {
    const blocked = harness();
    setupZoneListing(blocked, false);
    const refused = await blocked.call('preview_listing', { chainId: 1, items: [{ contract: COLLECTION, tokenId: '7', price: '1' }] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/cannot be listed on OSWiki/);

    const open = harness();
    setupZoneListing(open, false);
    open.chain.conduitBlocked.clear();
    const preview = await open.call('preview_listing', { chainId: 1, items: [{ contract: COLLECTION, tokenId: '7', price: '1' }] });
    expect(preview.isError).toBe(false);
    expect(preview.text).not.toMatch(/signed zone/);
  });

  it('refuses when the server names a foreign zone', async () => {
    const h = harness();
    setupZoneListing(h, true);
    h.api.routes.set('POST /v1/listings/requirements', (body) => {
      const requirements = listingRequirements(1, (body as { items: Array<{ contract: string; tokenId: string }> }).items);
      return { ...requirements, items: requirements.items.map(item => ({ ...item, zone: '0x1111111111111111111111111111111111111111', orderType: ZONE_ORDER_TYPE })) };
    });
    const preview = await h.call('preview_listing', { chainId: 1, items: [{ contract: COLLECTION, tokenId: '7', price: '1' }] });
    expect(preview.isError).toBe(true);
    expect(preview.text).toMatch(/unexpected zone/);
  });
});

describe('preview_buy + execute of an OSWiki zone listing', () => {
  const zoneOrder = buildListingOrder({ offerer: OTHER_SELLER, token: COLLECTION, tokenId: '1', isErc1155: false, unitPriceWei: ETH, feeBps: 100, feeRecipient: MAINNET_FEE_RECIPIENT, counter: 0n, durationSeconds: 86400, nowSeconds: Date.parse('2026-10-10T12:00:00Z') / 1000, signedZone: true });
  const askId = `oswiki-${hashOrderComponents(zoneOrder)}`;

  function setupZoneBuy(h: Harness, extraData: string) {
    h.api.routes.set(`POST /v1/listings/${askId}/buy-data`, () => ({
      askId,
      to: SEAPORT_ADDRESS,
      value: ETH.toString(),
      orderData: { parameters: serializeOrderComponents(zoneOrder), signature: vectors.orders.erc721.signature, numerator: 1, denominator: 1, extraData },
    }));
    h.api.routes.set(`GET /v1/listings/${askId}`, () => ({ contract: { address: COLLECTION }, tokenId: '1', maker: OTHER_SELLER, status: 'active' }));
  }

  it('asks for buy data as the sending wallet and sends the permission made out to it', async () => {
    const h = harness();
    setupZoneBuy(h, permit721.extraData);
    const preview = await h.call('preview_buy', { chainId: 1, askIds: [askId] });
    expect(preview.isError).toBe(false);
    const request = h.api.requests.find(entry => entry.path.endsWith('/buy-data'))!;
    expect((request.body as { buyer: string }).buyer).toBe(TEST_ADDRESS);

    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    const tx = h.chain.sent[0]!;
    expect(tx.value).toBe(ETH);
    const decoded = decodeFunctionData({ abi: FULFILL_ADVANCED_ORDER_ABI, data: tx.data.slice(0, -8) as Hex });
    const sent = decoded.args[0] as { parameters: { zone: string; orderType: number }; extraData: Hex };
    expect([sent.parameters.zone.toLowerCase(), sent.parameters.orderType, sent.extraData.toLowerCase()]).toEqual([SIGNED_ZONE_ADDRESS, 2, permit721.extraData]);
  });

  it('refuses a permission made out to another wallet before anything is sent', async () => {
    const h = harness();
    setupZoneBuy(h, permit721OtherBuyer.extraData);
    const preview = await h.call('preview_buy', { chainId: 1, askIds: [askId] });
    expect(preview.isError).toBe(true);
    expect(preview.text).toMatch(/signed zone permission is not for this wallet/);
    expect(h.chain.sent).toHaveLength(0);
  });
});
