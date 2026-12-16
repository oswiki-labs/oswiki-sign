import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { encodeMatchAdvancedOrders, OSWIKI_DOMAIN_TAG } from '../src/abi.js';
import { getOswikiFeeRecipient, OPENSEA_CONDUIT_ADDRESS, OPENSEA_CONDUIT_KEY, SEAPORT_ADDRESS, SIGNED_ZONE_ADDRESS, WRAPPED_NATIVE, ZERO_ADDRESS, ZERO_BYTES32 } from '../src/constants.js';
import { encodeSeaportCancel, prepareSeaportCancel } from '../src/seaport/cancel.js';
import { assertOswikiSeaportOrder, assertZonePermission, type BuyData } from '../src/seaport/fulfill.js';
import {
  assertOfferRequirements,
  assertOswikiPair,
  assertOswikiSeaportOffer,
  encodeOfferAccept,
  OfferGuardError,
  OfferRequirementsError,
  type AcceptOfferData,
  type OfferAcceptExpectation,
  type OfferRequirements,
  type OswikiPairData,
} from '../src/seaport/offer.js';
import { buildOfferOrder, LISTING_START_SKEW_SECONDS, pickOrderComponents, type OfferKind } from '../src/seaport/order.js';
import { assertSellBatch, encodeSellBatch, isSellBatchStale, SellBatchGuardError, type SellBatchData } from '../src/seaport/sell-batch.js';
import { hashOrderComponents, seaportOrderDigest, signSeaportBulkOrders, signSeaportOrder, verifySeaportOrderSignature } from '../src/seaport/sign.js';
import zoneVectors from './fixtures/seaport-offer-zone-vectors.json' with { type: 'json' };
import listingZoneVectors from './fixtures/seaport-zone-vectors.json' with { type: 'json' };
import vectors from './fixtures/seaport-vectors.json' with { type: 'json' };
import { COLLECTION, confirmIdOf, ETH, flat, fulfilledLog, harness, MAINNET_FEE_RECIPIENT, OTHER_SELLER, TEST_ADDRESS, type Harness } from './helpers.js';
import { matchCallOf, type WireFill } from './sell-batch-helpers.js';

type Json = Record<string, unknown>;
type ZoneCase = (typeof zoneVectors.cases)[number];

const PRISTINE = JSON.stringify(zoneVectors);
const NOW = 1767226000;
const OTHER = '0x1111111111111111111111111111111111111111';
const OPENSEA_ZONE = '0x000056f7000000ece9003ca63978907a00ffd100';
const vectorSigner = privateKeyToAccount(zoneVectors.signerPrivateKey as Hex);
const byName = (name: string): ZoneCase => zoneVectors.cases.find(entry => entry.name === name)!;
const ITEM = byName('item erc721');
const ITEM_1155 = byName('item erc1155');
const COLL = byName('collection');
const PLAIN: Record<string, { parameters: Record<string, unknown> }> = {
  'item erc721': vectors.offers.offerErc721,
  'item erc1155': vectors.offers.offerErc1155,
  collection: vectors.offers.offerCollection,
  'item erc721 apechain': vectors.offers.offerErc721.apechain,
  'collection apechain': vectors.offers.offerCollection.apechain,
};

/** Byte offsets (hex characters after 0x) inside the 146-byte permission. */
const FULFILLER_AT = 2;
const EXPIRY_AT = 42;
const CONTEXT_AT = 186;
const IDENTIFIER_AT = CONTEXT_AT + 2;
const VALIDATOR_AT = IDENTIFIER_AT + 64;

function splice(extraData: string, at: number, replacement: string): string {
  const body = extraData.slice(2);
  return `0x${body.slice(0, at)}${replacement}${body.slice(at + replacement.length)}`;
}

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, '0');
const expiryHex = (seconds: number) => seconds.toString(16).padStart(16, '0');

function get(data: Json, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Json)[key], data);
}

function set(data: Json, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  (keys.length ? get(data, keys.join('.')) as Json : data)[last] = value;
}

function acceptData(c: ZoneCase): Json {
  return {
    bidId: `oswiki-${c.orderHash}`,
    kind: c.kind,
    to: SEAPORT_ADDRESS,
    value: '0',
    method: c.accept.method,
    amounts: structuredClone(c.accept.amounts),
    approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
    currency: WRAPPED_NATIVE[c.chainId],
    orders: structuredClone(c.accept.orders),
    criteriaResolvers: structuredClone(c.accept.criteriaResolvers),
    fulfillments: structuredClone(c.accept.fulfillments),
    recipient: c.accept.recipient,
  };
}

function acceptExpected(c: ZoneCase, patch: Partial<OfferAcceptExpectation> = {}): OfferAcceptExpectation {
  return { chainId: c.chainId, bidId: `oswiki-${c.orderHash}`, maker: zoneVectors.signer, fulfiller: c.accept.fulfiller, contract: COLLECTION, tokenId: c.accept.tokenId, kind: c.kind as OfferKind, counter: 0n, nowSeconds: NOW, ...patch };
}

function pairData(c: ZoneCase): Json {
  return {
    bidId: `oswiki-${c.orderHash}`,
    kind: c.kind,
    advancedOrder: structuredClone(c.accept.orders[0]),
    mirrorOrder: structuredClone(c.accept.orders[1]),
    criteriaResolvers: structuredClone(c.accept.criteriaResolvers),
    fulfillments: structuredClone(c.accept.fulfillments),
    amounts: structuredClone(c.accept.amounts),
  };
}

describe('zone offer vectors: build, hash and signature', () => {
  const VECTOR_START = Number(ITEM.parameters.startTime);

  it.each(zoneVectors.cases.map(c => [c.name, c] as const))('%s: struct hash, digest and signature byte for byte', async (_name, c) => {
    const order = pickOrderComponents(c.parameters);
    expect([order.zone, order.orderType, order.zoneHash, order.conduitKey]).toEqual([SIGNED_ZONE_ADDRESS, 2, ZERO_BYTES32, ZERO_BYTES32]);
    expect(hashOrderComponents(order)).toBe(c.orderHash);
    expect(seaportOrderDigest(c.chainId, order)).toBe(c.digest);
    expect((await signSeaportOrder(vectorSigner, order, { chainId: c.chainId })).signature).toBe(c.signature);
    await expect(verifySeaportOrderSignature({ chainId: c.chainId, offerer: zoneVectors.signer, orderHash: c.orderHash as Hex, signature: c.signature as Hex })).resolves.toBe(true);
  });

  it.each(zoneVectors.cases.map(c => [c.name, c] as const))('%s: buildOfferOrder with the signed zone gives the vector, without it the plain offer', (_name, c) => {
    const fixture = pickOrderComponents(c.parameters);
    const input = {
      offerer: zoneVectors.signer,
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
      durationSeconds: Number(fixture.endTime) - VECTOR_START,
      nowSeconds: VECTOR_START + LISTING_START_SKEW_SECONDS,
      salt: fixture.salt,
    };
    const zoned = buildOfferOrder({ ...input, signedZone: true });
    expect(zoned).toEqual(fixture);
    expect(hashOrderComponents(zoned)).toBe(c.orderHash);

    const plain = pickOrderComponents(PLAIN[c.name]!.parameters);
    expect(buildOfferOrder(input)).toEqual(plain);
    expect(buildOfferOrder({ ...input, signedZone: false })).toEqual(plain);
    expect({ ...plain, zone: SIGNED_ZONE_ADDRESS, orderType: 2 }).toEqual(fixture);
  });

  it('signs two zone collection offers as one bulk tree that verifies leaf by leaf', async () => {
    const leaves = [pickOrderComponents(COLL.parameters), { ...pickOrderComponents(COLL.parameters), salt: 1n }];
    const signed = await signSeaportBulkOrders(vectorSigner, leaves, { chainId: 1 });
    for (const entry of signed) {
      expect(entry.order.zone).toBe(SIGNED_ZONE_ADDRESS);
      await expect(verifySeaportOrderSignature({ chainId: 1, offerer: zoneVectors.signer, orderHash: entry.orderHash, signature: entry.signature })).resolves.toBe(true);
    }
  });
});

describe('zone permission (SIP-7 extraData)', () => {
  const fail = (reason: string): never => {
    throw new OfferGuardError(reason);
  };

  it.each(zoneVectors.cases.map(c => [c.name, c] as const))('%s: layout and the shared check', (_name, c) => {
    const { permission } = c;
    expect(permission.context).toBe(`0x${permission.substandard.toString(16).padStart(2, '0')}${word(BigInt(permission.identifier))}${permission.transferValidator.slice(2)}`);
    expect(permission.extraData.length).toBe(2 + 146 * 2);
    expect(permission.extraData.slice(2, 4)).toBe('00');
    expect(`0x${permission.extraData.slice(4, 44)}`).toBe(permission.fulfiller);
    expect(permission.extraData.slice(44, 60)).toBe(expiryHex(permission.expiration));
    expect(`0x${permission.extraData.slice(2 + CONTEXT_AT)}`).toBe(permission.context);
    expect(permission.identifier).toBe(c.accept.tokenId);
    expect(c.accept.orders[0]!.extraData).toBe(permission.extraData);
    expect(assertZonePermission(permission.extraData, { isErc1155: permission.substandard === 9, fulfiller: permission.fulfiller, identifier: BigInt(permission.identifier), nowSeconds: NOW }, fail)).toBe(permission.expiration);
  });

  it('runs out at its expiration, not a second later', () => {
    const { permission } = ITEM;
    const check = (nowSeconds: number) => assertZonePermission(permission.extraData, { isErc1155: false, fulfiller: permission.fulfiller, identifier: 1n, nowSeconds }, fail);
    expect(check(permission.expiration - 1)).toBe(permission.expiration);
    expect(() => check(permission.expiration)).toThrow('signed zone permission has expired');
  });
});

describe('buy guard: the same permission check, identifier 0', () => {
  const permit = listingZoneVectors.cases[0]!;
  const zonedListing = (extraData: string): BuyData => ({
    to: SEAPORT_ADDRESS,
    value: '1000000000000000000',
    orderData: { parameters: { ...structuredClone(vectors.orders.erc721.parameters), zone: SIGNED_ZONE_ADDRESS, orderType: 2 }, signature: vectors.orders.erc721.signature, numerator: 1, denominator: 1, extraData },
  });

  it('passes before the expiration and without a time, refuses at it', () => {
    expect(() => assertOswikiSeaportOrder(zonedListing(permit.extraData), { fulfiller: permit.fulfiller, nowSeconds: permit.expiration - 1 })).not.toThrow();
    expect(() => assertOswikiSeaportOrder(zonedListing(permit.extraData), { fulfiller: permit.fulfiller })).not.toThrow();
    expect(() => assertOswikiSeaportOrder(zonedListing(permit.extraData), { fulfiller: permit.fulfiller, nowSeconds: permit.expiration })).toThrow('signed zone permission has expired');
  });

  it('refuses a permission without a transfer validator and an offer permission (token id) on a listing', () => {
    expect(() => assertOswikiSeaportOrder(zonedListing(splice(permit.extraData, VALIDATOR_AT, '0'.repeat(40))), { fulfiller: permit.fulfiller })).toThrow('signed zone permission names no transfer validator');
    expect(() => assertOswikiSeaportOrder(zonedListing(splice(permit.extraData, IDENTIFIER_AT, word(1))), { fulfiller: permit.fulfiller })).toThrow('signed zone permission has the wrong shape');
  });

  it('refuses an expired permission in preview_buy before anything is sent', async () => {
    const order = pickOrderComponents({ ...vectors.orders.erc721.parameters, zone: SIGNED_ZONE_ADDRESS, orderType: 2 });
    const askId = `oswiki-${hashOrderComponents(order)}`;
    const h = harness({ now: (permit.expiration + 1) * 1000 });
    h.api.routes.set(`POST /v1/listings/${askId}/buy-data`, () => zonedListing(permit.extraData));
    h.api.routes.set(`GET /v1/listings/${askId}`, () => ({ contract: { address: COLLECTION }, tokenId: '1', maker: OTHER_SELLER, status: 'active' }));
    const preview = await h.call('preview_buy', { chainId: 1, askIds: [askId] });
    expect(preview.isError).toBe(true);
    expect(preview.text).toContain('signed zone permission has expired');
    expect(h.chain.sent).toHaveLength(0);
  });
});

describe('accept guard: zone offers through matchAdvancedOrders', () => {
  it.each(zoneVectors.cases.map(c => [c.name, c] as const))('%s: passes and encodes accept.calldata, the sent copy with the OSWiki tag', (_name, c) => {
    const guarded = assertOswikiSeaportOffer(acceptData(c) as AcceptOfferData, acceptExpected(c));
    expect(guarded.route).toBe('match');
    expect(guarded.kind).toBe(c.kind);
    expect(guarded.tokenId).toBe(BigInt(c.accept.tokenId));
    expect(guarded.expiresAt).toBe(c.permission.expiration);
    if (guarded.route === 'match') {
      expect(guarded.criteriaResolvers).toHaveLength(c.kind === 'collection' ? 1 : 0);
      expect(guarded.orders[0]!.extraData).toBe(c.permission.extraData);
      expect(guarded.orders[1]!.extraData).toBe('0x');
      expect(encodeMatchAdvancedOrders(guarded.orders, guarded.criteriaResolvers, guarded.fulfillments, guarded.recipient)).toBe(c.accept.sentCalldata);
    }
    const sent = encodeOfferAccept(guarded);
    expect(sent).toBe(c.accept.sentCalldata);
    expect(sent).toBe(`${c.accept.calldata}${OSWIKI_DOMAIN_TAG.slice(2)}`);
  });

  it('still sends a plain item offer through the basic route with zone 0 and no extraData', () => {
    const vector = vectors.offers.offerErc721;
    const guarded = assertOswikiSeaportOffer({
      bidId: `oswiki-${vector.orderHash}`,
      kind: 'item',
      to: SEAPORT_ADDRESS,
      value: '0',
      method: 'fulfillBasicOrder_efficient_6GL6yc',
      amounts: { offerWei: '1000000000000000000', feeWei: '10000000000000000', royaltyWei: '50000000000000000', sellerNetWei: '940000000000000000' },
      approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
      basicOrderParameters: vector.basicOrderParameters as unknown as Record<string, unknown>,
    }, { chainId: 1, bidId: `oswiki-${vector.orderHash}`, maker: vectors.signer.address, fulfiller: TEST_ADDRESS, contract: COLLECTION, tokenId: '1', kind: 'item', counter: 0n });
    expect(guarded.route).toBe('basic');
    expect(guarded.expiresAt).toBe(Number(pickOrderComponents(vector.parameters).endTime));
    expect(encodeOfferAccept(guarded)).toBe(vector.sentCalldata);
  });

  const BID = 'orders.0.parameters';
  const PERMISSION = 'orders.0.extraData';
  const rejections: Array<[name: string, reason: string, c: ZoneCase, mutate: (data: Json, expected: OfferAcceptExpectation) => void]> = [
    ['a permission for another wallet', 'signed zone permission is not for this wallet', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, FULFILLER_AT, OTHER.slice(2)))],
    ['a permission checked for another seller', 'signed zone permission is not for this wallet', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, FULFILLER_AT, OTHER_SELLER.slice(2)))],
    ['an expired permission', 'signed zone permission has expired', ITEM, (_data, expected) => Object.assign(expected, { nowSeconds: ITEM.permission.expiration })],
    ['a permission that ran out a minute ago', 'signed zone permission has expired', COLL, (_data, expected) => Object.assign(expected, { nowSeconds: COLL.permission.expiration + 60 })],
    ['the ERC-1155 substandard on an ERC-721', 'signed zone permission names the wrong token standard', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, CONTEXT_AT, '09'))],
    ['the ERC-721 substandard on an ERC-1155', 'signed zone permission names the wrong token standard', ITEM_1155, data => set(data, PERMISSION, splice(ITEM_1155.permission.extraData, CONTEXT_AT, '08'))],
    ['another substandard', 'signed zone permission has the wrong shape', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, CONTEXT_AT, '07'))],
    ['a permission for another token (item)', 'signed zone permission has the wrong shape', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, IDENTIFIER_AT, word(2)))],
    ['a permission for another token (collection)', 'signed zone permission has the wrong shape', COLL, data => set(data, PERMISSION, splice(COLL.permission.extraData, IDENTIFIER_AT, word(43)))],
    ['a listing permission (identifier 0) on an offer', 'signed zone permission has the wrong shape', COLL, data => set(data, PERMISSION, splice(COLL.permission.extraData, IDENTIFIER_AT, word(0)))],
    ['selling another token into the collection offer', 'signed zone permission has the wrong shape', COLL, (_data, expected) => Object.assign(expected, { tokenId: '43' })],
    ['no transfer validator', 'signed zone permission names no transfer validator', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, VALIDATOR_AT, '0'.repeat(40)))],
    ['another SIP-6 version', 'signed zone permission has the wrong shape', ITEM, data => set(data, PERMISSION, splice(ITEM.permission.extraData, 0, '01'))],
    ['a trailing byte', 'signed zone permission has the wrong shape', ITEM, data => set(data, PERMISSION, `${ITEM.permission.extraData}00`)],
    ['a permission one byte short', 'signed zone permission has the wrong shape', COLL, data => set(data, PERMISSION, COLL.permission.extraData.slice(0, -2))],
    ['no permission', 'signed zone permission has the wrong shape', ITEM, data => set(data, PERMISSION, '0x')],
    ['a missing extraData field', 'signed zone permission has the wrong shape', COLL, data => set(data, PERMISSION, undefined)],
    ['the permission on the mirror too', 'zone-0 orders carry no extraData', ITEM, data => set(data, 'orders.1.extraData', ITEM.permission.extraData)],
    ['the signed zone with FULL_OPEN', 'signed zone offers must be FULL_RESTRICTED', COLL, data => set(data, `${BID}.orderType`, 0)],
    ['the signed zone with PARTIAL_RESTRICTED', 'signed zone offers must be FULL_RESTRICTED', ITEM_1155, data => set(data, `${BID}.orderType`, 3)],
    ['zone 0 with FULL_RESTRICTED', 'orderType must be FULL_OPEN', COLL, data => set(data, `${BID}.zone`, ZERO_ADDRESS)],
    ['the signed zone with a zoneHash', 'signed zone offers take no zoneHash', COLL, data => set(data, `${BID}.zoneHash`, `0x${'01'.repeat(32)}`)],
    ['OpenSea\'s signed zone', 'zone must be 0', COLL, data => set(data, `${BID}.zone`, OPENSEA_ZONE)],
    ['a plain item offer through the match route', 'item offers fill through the basic route', ITEM, (data) => {
      set(data, `${BID}.zone`, ZERO_ADDRESS);
      set(data, `${BID}.orderType`, 0);
    }],
    ['an item offer of another zone through the match route', 'item offers fill through the basic route', ITEM, data => set(data, `${BID}.zone`, OPENSEA_ZONE)],
    ['a zone item offer with a criteria resolver', 'item offers take no criteria resolver', ITEM, data => set(data, 'criteriaResolvers', structuredClone(COLL.accept.criteriaResolvers).map(r => ({ ...r, identifier: '1' })))],
    ['a zone collection offer without its resolver', 'exactly one criteria resolver required', COLL, data => set(data, 'criteriaResolvers', [])],
    ['a zone collection offer on the basic route', 'collection offers fill through matchAdvancedOrders', COLL, data => set(data, 'method', 'fulfillBasicOrder_efficient_6GL6yc')],
    ['a zone item offer as a third order', 'exactly two orders required', ITEM, data => (get(data, 'orders') as Json[]).push(structuredClone(ITEM.accept.orders[1]) as unknown as Json)],
    ['a recipient other than the seller', 'recipient must be you', ITEM, data => set(data, 'recipient', OTHER)],
    ['a moved bidder counter', 'order does not hash to this offer', ITEM, (_data, expected) => Object.assign(expected, { counter: 1n })],
  ];

  it.each(rejections)('refuses %s', (_name, reason, c, mutate) => {
    const data = acceptData(c);
    const expected = acceptExpected(c);
    mutate(data, expected);
    expect(() => assertOswikiSeaportOffer(data as AcceptOfferData, expected)).toThrow(new OfferGuardError(reason).message);
  });
});

describe('pair guard: a zone offer as one pair of a larger match', () => {
  it.each([ITEM, COLL].map(c => [c.name, c] as const))('%s: passes, expires with its permission and encodes the pinned calldata', (_name, c) => {
    const pair = assertOswikiPair(pairData(c) as OswikiPairData, { chainId: c.chainId, maker: zoneVectors.signer, fulfiller: c.accept.fulfiller, contract: COLLECTION, tokenId: c.accept.tokenId, counter: 0n, nowSeconds: NOW });
    expect(pair.orderHash).toBe(c.orderHash);
    expect(pair.order.extraData).toBe(c.permission.extraData);
    expect(pair.expiresAt).toBe(c.permission.expiration);
    expect(encodeMatchAdvancedOrders([pair.order, pair.mirror], pair.resolvers, pair.fulfillments, c.accept.recipient as Address)).toBe(c.accept.sentCalldata);
  });

  it('refuses a permission made out to another wallet and an expired one', () => {
    const expected = { chainId: 1, maker: zoneVectors.signer, fulfiller: ITEM.accept.fulfiller, contract: COLLECTION, tokenId: '1', counter: 0n, nowSeconds: NOW };
    const other = pairData(ITEM);
    set(other, 'advancedOrder.extraData', splice(ITEM.permission.extraData, FULFILLER_AT, OTHER.slice(2)));
    expect(() => assertOswikiPair(other as OswikiPairData, expected)).toThrow('signed zone permission is not for this wallet');
    expect(() => assertOswikiPair(pairData(ITEM) as OswikiPairData, { ...expected, nowSeconds: ITEM.permission.expiration })).toThrow('signed zone permission has expired');
  });
});

/** Two zone offers sold in one call: the item offer for #1 and the collection offer for #42. */
function zoneBatch(): SellBatchData & { fills: WireFill[] } {
  const fills = [ITEM, COLL].map((c): WireFill => ({
    tokenId: c.accept.tokenId,
    book: 'oswiki',
    bidId: `oswiki-${c.orderHash}`,
    kind: c.kind as WireFill['kind'],
    maker: zoneVectors.signer,
    orderHash: c.orderHash,
    counter: '0',
    advancedOrder: structuredClone(c.accept.orders[0]) as unknown as WireFill['advancedOrder'],
    mirrorOrder: structuredClone(c.accept.orders[1]) as unknown as WireFill['mirrorOrder'],
    criteriaResolvers: structuredClone(c.accept.criteriaResolvers),
    fulfillments: structuredClone(c.accept.fulfillments),
    amounts: { offerWei: c.accept.amounts.offerWei, oswikiFeeWei: c.accept.amounts.feeWei, royaltyWei: c.accept.amounts.royaltyWei, otherFeesWei: '0', sellerNetWei: c.accept.amounts.sellerNetWei },
    expiresAt: c.permission.expiration,
  }));
  return {
    method: 'matchAdvancedOrders',
    to: SEAPORT_ADDRESS,
    value: '0',
    recipient: TEST_ADDRESS,
    fulfillerConduitKey: OPENSEA_CONDUIT_KEY,
    currency: { address: WRAPPED_NATIVE[1]!, decimals: 18 },
    approvals: { nft: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS } },
    fills,
    skipped: [],
    unmatched: [],
    openSeaChecked: true,
    amounts: { offerWei: (2n * ETH).toString(), oswikiFeeWei: (2n * ETH / 100n).toString(), royaltyWei: (ETH / 10n).toString(), otherFeesWei: '0', sellerNetWei: (188n * ETH / 100n).toString() },
    expiresAt: ITEM.permission.expiration,
    match: matchCallOf(fills, TEST_ADDRESS),
  };
}

const batchExpectation = (nowSeconds = NOW) => ({ chainId: 1, seller: TEST_ADDRESS, contract: COLLECTION, tokenIds: ['1', '42'], counters: { [zoneVectors.signer]: 0n }, nowSeconds });

describe('sell batch with zone offers', () => {
  it('guards both zone pairs, keeps their permissions in the call and expires with the earliest permission', () => {
    const guarded = assertSellBatch(zoneBatch(), batchExpectation());
    expect(guarded.fills.map(fill => [fill.tokenId, fill.kind, fill.order.extraData, fill.expiresAt])).toEqual([
      [1n, 'item', ITEM.permission.extraData, ITEM.permission.expiration],
      [42n, 'collection', COLL.permission.extraData, COLL.permission.expiration],
    ]);
    expect(guarded.expiresAt).toBe(ITEM.permission.expiration);
    expect(guarded.call.orders.map(order => order.extraData)).toEqual([ITEM.permission.extraData, COLL.permission.extraData, '0x', '0x']);
    expect(encodeSellBatch(guarded).endsWith(OSWIKI_DOMAIN_TAG.slice(2))).toBe(true);
    expect(isSellBatchStale(NOW * 1000, guarded, NOW * 1000)).toBe(false);
    expect(isSellBatchStale(NOW * 1000, guarded, (ITEM.permission.expiration - 30) * 1000)).toBe(true);
  });

  it('refuses a fill whose expiry leaves out the permission, a permission for another wallet and an expired one', () => {
    const ignoringPermission = zoneBatch();
    ignoringPermission.fills[0]!.expiresAt = Number(ITEM.accept.orders[1]!.parameters.endTime);
    expect(() => assertSellBatch(ignoringPermission, batchExpectation())).toThrow(new SellBatchGuardError('token 1: expiry').message);

    const otherWallet = zoneBatch();
    otherWallet.fills[1]!.advancedOrder.extraData = splice(COLL.permission.extraData, FULFILLER_AT, OTHER.slice(2));
    expect(() => assertSellBatch(otherWallet, batchExpectation())).toThrow(new SellBatchGuardError('token 42: signed zone permission is not for this wallet').message);

    expect(() => assertSellBatch(zoneBatch(), batchExpectation(ITEM.permission.expiration))).toThrow(new SellBatchGuardError('token 1: signed zone permission has expired').message);
  });
});

describe('preview_sell_into_offers + execute with zone offers', () => {
  function setupZoneSell(h: Harness, answer: () => SellBatchData = zoneBatch) {
    for (const tokenId of ['1', '42']) h.chain.owners.set(`${COLLECTION}:${tokenId}`, TEST_ADDRESS);
    h.chain.approvals.add(COLLECTION);
    h.chain.conduitBlocked.add(COLLECTION);
    h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Koda', stats: { floorPrice: 0.9, currency: 'ETH' } }));
    h.api.routes.set('GET /v1/listings', () => []);
    h.api.routes.set('POST /v1/bids/sell-batch-data', answer);
  }
  const logs = () => [ITEM, COLL].map(c => fulfilledLog(c.orderHash as Hex, OTHER_SELLER, { token: COLLECTION, identifier: BigInt(c.accept.tokenId) }));

  it('sells into zone offers on a collection that blocks the bare conduit, permissions in the sent call', async () => {
    const h = harness({ now: NOW * 1000, logsFor: tx => (tx.to === SEAPORT_ADDRESS ? logs() : []) });
    setupZoneSell(h);
    const preview = await h.call('preview_sell_into_offers', { chainId: 1, contract: COLLECTION, tokenIds: ['1', '42'] });
    expect(preview.isError).toBe(false);
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('2 of 2 NFTs sold');
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.sent[0]!.data).toBe(encodeSellBatch(assertSellBatch(zoneBatch(), batchExpectation())));
    expect(h.chain.sent[0]!.data).toContain(ITEM.permission.extraData.slice(2));
    expect(h.chain.sent[0]!.data).toContain(COLL.permission.extraData.slice(2));
  });

  it('still refuses when a plain OSWiki offer is part of the batch on such a collection', async () => {
    const h = harness({ now: NOW * 1000 });
    const offers = vectors.offers.acceptCollection;
    const plain = (): SellBatchData => {
      const data = zoneBatch();
      const fill = data.fills[1]!;
      fill.bidId = `oswiki-${offers.bidOrderHash}`;
      fill.orderHash = offers.bidOrderHash;
      fill.advancedOrder = structuredClone(offers.orders[0]) as unknown as WireFill['advancedOrder'];
      fill.mirrorOrder = structuredClone(offers.orders[1]) as unknown as WireFill['mirrorOrder'];
      fill.expiresAt = Number(offers.orders[1]!.parameters.endTime);
      data.expiresAt = Math.min(fill.expiresAt, ITEM.permission.expiration);
      data.match = matchCallOf(data.fills, TEST_ADDRESS);
      return data;
    };
    setupZoneSell(h, plain);
    const preview = await h.call('preview_sell_into_offers', { chainId: 1, contract: COLLECTION, tokenIds: ['1', '42'] });
    expect(preview.isError).toBe(true);
    expect(preview.text).toContain('This collection blocks transfers through the OpenSea conduit, so its NFTs cannot be sold into offers here.');
  });
});

function requirements(item: Json = {}, kind: OfferKind = 'item'): OfferRequirements {
  return {
    seaport: SEAPORT_ADDRESS,
    conduitKey: ZERO_BYTES32,
    sellerConduitKey: OPENSEA_CONDUIT_KEY,
    currency: { address: WRAPPED_NATIVE[1]!, symbol: 'WETH', decimals: 18 },
    feeRecipient: MAINNET_FEE_RECIPIENT,
    feeBps: 100,
    balanceWei: '0',
    allowanceWei: '0',
    openOffersWei: '0',
    requiredAllowanceWei: ETH.toString(),
    items: [{ contract: COLLECTION, tokenId: kind === 'item' ? '1' : null, kind, isErc1155: false, blocked: false, reason: null, feeWei: (ETH / 100n).toString(), royaltyRecipient: '0x000000000000000000000000000000000000dead', royaltyWei: (ETH / 20n).toString(), sellerNetWei: (94n * ETH / 100n).toString(), ...item }],
  } as OfferRequirements;
}

const requirementsInput = (kind: OfferKind = 'item') => ({ chainId: 1, maker: TEST_ADDRESS, items: [{ kind, contract: COLLECTION, tokenId: kind === 'item' ? '1' : null, amountWei: ETH, quantity: 1 }] });

describe('offer requirements with the signed zone', () => {
  it('marks a zone row (item and collection) and leaves a plain row plain', () => {
    expect(assertOfferRequirements(requirements({ zone: SIGNED_ZONE_ADDRESS, orderType: 2 }), requirementsInput()).items[0]!.signedZone).toBe(true);
    expect(assertOfferRequirements(requirements({ zone: SIGNED_ZONE_ADDRESS.toUpperCase().replace('0X', '0x'), orderType: 2 }, 'collection'), requirementsInput('collection')).items[0]!.signedZone).toBe(true);
    expect(assertOfferRequirements(requirements(), requirementsInput()).items[0]!.signedZone).toBe(false);
  });

  it.each([
    ['another zone', { zone: OPENSEA_ZONE, orderType: 2 }, 'unexpected zone'],
    ['the zero zone', { zone: ZERO_ADDRESS, orderType: 2 }, 'unexpected zone'],
    ['an order type without the zone', { orderType: 2 }, 'unexpected zone'],
    ['the zone without an order type', { zone: SIGNED_ZONE_ADDRESS }, 'unexpected order type'],
    ['the zone with FULL_OPEN', { zone: SIGNED_ZONE_ADDRESS, orderType: 0 }, 'unexpected order type'],
    ['the zone with PARTIAL_RESTRICTED', { zone: SIGNED_ZONE_ADDRESS, orderType: 3 }, 'unexpected order type'],
    ['the order type as a string', { zone: SIGNED_ZONE_ADDRESS, orderType: '2' }, 'unexpected order type'],
    ['the listing form of the order type', { zone: SIGNED_ZONE_ADDRESS, orderType: { erc721: 2, erc1155: 3 } }, 'unexpected order type'],
    ['a blocked zone row', { zone: SIGNED_ZONE_ADDRESS, orderType: 2, blocked: true }, 'this collection only trades through OpenSea\'s own zone'],
  ])('refuses %s', (_name, item, reason) => {
    expect(() => assertOfferRequirements(requirements(item), requirementsInput())).toThrow(new OfferRequirementsError(reason).message);
  });
});

function setupZoneOffer(h: Harness, zone: Json = { zone: SIGNED_ZONE_ADDRESS, orderType: 2 }) {
  h.api.routes.set('POST /v1/bids/requirements', (body) => {
    const item = (body as { items: Array<{ kind: OfferKind; contract: string; tokenId: string | null; amountWei: string; quantity: number }> }).items[0]!;
    const amount = BigInt(item.amountWei);
    const base = requirements({ contract: item.contract, tokenId: item.tokenId, feeWei: (amount / 100n).toString(), royaltyWei: (amount / 20n).toString(), sellerNetWei: (amount - amount / 100n - amount / 20n).toString(), ...zone }, item.kind);
    return { ...base, requiredAllowanceWei: (amount * BigInt(item.quantity)).toString() };
  });
  h.api.routes.set('POST /v1/orders/bids', body => ({ bidId: `oswiki-${(body as { seaport: { orderHash: string } }).seaport.orderHash}` }));
  h.api.routes.set('POST /v1/orders/bids/bulk', body => ({ results: (body as { offers: unknown[] }).offers.map(() => ({ success: true })), created: (body as { offers: unknown[] }).offers.length, failed: 0 }));
}

describe('preview_offer + execute through the signed zone', () => {
  it('signs a zone item offer, says so on the card and posts it', async () => {
    const h = harness();
    setupZoneOffer(h);
    h.chain.wrappedBalance = ETH;
    h.chain.allowance = ETH;
    const preview = await h.call('preview_offer', { chainId: 1, contract: COLLECTION, tokenId: '7', price: '0.4' });
    expect(preview.isError).toBe(false);
    expect(flat(preview.text)).toContain('Offered through Yuga\'s signed zone (this collection requires it)');
    expect(preview.text).toContain(`through Yuga's signed zone ${SIGNED_ZONE_ADDRESS} (order type 2)`);

    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    const posted = (h.api.requests.find(request => request.path === '/v1/orders/bids')!.body as { seaport: { parameters: Json; signature: Hex; orderHash: Hex } }).seaport;
    const order = pickOrderComponents(posted.parameters);
    expect([order.zone, order.orderType, order.zoneHash, order.conduitKey]).toEqual([SIGNED_ZONE_ADDRESS, 2, ZERO_BYTES32, ZERO_BYTES32]);
    expect(order.consideration[0]).toMatchObject({ itemType: 2, token: COLLECTION, identifierOrCriteria: 7n, recipient: TEST_ADDRESS });
    expect(hashOrderComponents(order)).toBe(posted.orderHash);
    await expect(verifySeaportOrderSignature({ chainId: 1, offerer: TEST_ADDRESS, orderHash: posted.orderHash, signature: posted.signature })).resolves.toBe(true);
  });

  it('signs zone collection offers as one bulk tree, each FULL_RESTRICTED', async () => {
    const h = harness();
    setupZoneOffer(h);
    h.chain.wrappedBalance = 2n * ETH;
    h.chain.allowance = 2n * ETH;
    const preview = await h.call('preview_offer', { chainId: 1, contract: COLLECTION, price: '0.4', quantity: 3 });
    expect(preview.isError).toBe(false);
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    const offers = (h.api.requests.find(request => request.path === '/v1/orders/bids/bulk')!.body as { offers: Array<{ seaport: { parameters: Json; signature: Hex; orderHash: Hex } }> }).offers;
    expect(offers).toHaveLength(3);
    for (const { seaport } of offers) {
      const order = pickOrderComponents(seaport.parameters);
      expect([order.zone, order.orderType, order.consideration[0]!.itemType]).toEqual([SIGNED_ZONE_ADDRESS, 2, 4]);
      await expect(verifySeaportOrderSignature({ chainId: 1, offerer: TEST_ADDRESS, orderHash: seaport.orderHash, signature: seaport.signature })).resolves.toBe(true);
    }
  });

  it('keeps a plain offer plain and shows no zone line', async () => {
    const h = harness();
    setupZoneOffer(h, {});
    h.chain.wrappedBalance = ETH;
    h.chain.allowance = ETH;
    const preview = await h.call('preview_offer', { chainId: 1, contract: COLLECTION, tokenId: '7', price: '0.4' });
    expect(preview.text).not.toMatch(/signed zone/);
    await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    const order = pickOrderComponents((h.api.requests.find(request => request.path === '/v1/orders/bids')!.body as { seaport: { parameters: Json } }).seaport.parameters);
    expect([order.zone, order.orderType]).toEqual([ZERO_ADDRESS, 0]);
  });

  it.each([
    ['a foreign zone', { zone: OPENSEA_ZONE, orderType: 2 }, /unexpected zone/],
    ['the listing form of the order type', { zone: SIGNED_ZONE_ADDRESS, orderType: { erc721: 2, erc1155: 3 } }, /unexpected order type/],
  ])('refuses %s before anything is signed', async (_name, zone, message) => {
    const h = harness();
    setupZoneOffer(h, zone);
    const preview = await h.call('preview_offer', { chainId: 1, contract: COLLECTION, tokenId: '7', price: '0.4' });
    expect(preview.isError).toBe(true);
    expect(preview.text).toMatch(message);
    expect(preview.text).toContain('Nothing was signed');
  });
});

const ACCEPT_BID = `oswiki-${ITEM.orderHash}`;

/** A zone item offer for #1 of a collection whose validator blocks the bare OpenSea conduit. */
function setupZoneAccept(h: Harness, answers: Array<() => Json> = [() => acceptData(ITEM)]) {
  h.chain.owners.set(`${COLLECTION}:1`, TEST_ADDRESS);
  h.chain.conduitBlocked.add(COLLECTION);
  h.api.routes.set(`GET /v1/bids/${ACCEPT_BID}`, () => ({ bidId: ACCEPT_BID, kind: 'single-token', tokenId: '1', contract: { address: COLLECTION }, maker: OTHER_SELLER }));
  h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Koda', stats: { floorPrice: 1.2 } }));
  let call = 0;
  h.api.routes.set(`POST /v1/bids/${ACCEPT_BID}/accept-data`, () => answers[Math.min(call++, answers.length - 1)]!());
}

const acceptDataRequests = (h: Harness) => h.api.requests.filter(request => request.path === `/v1/bids/${ACCEPT_BID}/accept-data`);

function withPermission(extraData: string): () => Json {
  return () => {
    const data = acceptData(ITEM);
    set(data, 'orders.0.extraData', extraData);
    return data;
  };
}
const FRESH_EXPIRY = ITEM.permission.expiration + 300;
const FRESH_PERMISSION = splice(ITEM.permission.extraData, EXPIRY_AT, expiryHex(FRESH_EXPIRY));

function zoneAcceptHarness(approvalTakesSeconds: number | null): Harness {
  let h: Harness | undefined;
  h = harness({
    now: NOW * 1000,
    logsFor: (tx) => {
      if (tx.to === COLLECTION) {
        h!.chain.approvals.add(COLLECTION);
        if (approvalTakesSeconds !== null) h!.setNow((NOW + approvalTakesSeconds) * 1000);
        return [];
      }
      return [fulfilledLog(ITEM.orderHash as Hex, OTHER_SELLER, { token: COLLECTION, identifier: 1n })];
    },
  });
  return h;
}

describe('preview_accept_offer + execute of a zone offer', () => {
  it('accepts a zone item offer on a collection that blocks the bare conduit and sends the vector calldata', async () => {
    const h = zoneAcceptHarness(null);
    setupZoneAccept(h);
    h.chain.approvals.add(COLLECTION);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    expect(preview.isError).toBe(false);
    expect(flat(preview.text)).toContain('Through Yuga\'s signed zone (this collection requires it)');
    expect(preview.text).toContain(`through Yuga's signed zone ${SIGNED_ZONE_ADDRESS} with a permission made out to this wallet`);
    expect((acceptDataRequests(h)[0]!.body as { fulfiller: string }).fulfiller).toBe(TEST_ADDRESS);

    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Sold');
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.sent[0]!.data).toBe(ITEM.accept.sentCalldata);
    expect(acceptDataRequests(h)).toHaveLength(2);
  });

  it('still refuses a plain offer on a collection that blocks the bare conduit', async () => {
    const vector = vectors.offers.offerErc721;
    const bidId = `oswiki-${vector.orderHash}`;
    const h = harness();
    h.chain.owners.set(`${COLLECTION}:1`, TEST_ADDRESS);
    h.chain.conduitBlocked.add(COLLECTION);
    h.api.routes.set(`GET /v1/bids/${bidId}`, () => ({ kind: 'single-token', tokenId: '1', contract: { address: COLLECTION }, maker: OTHER_SELLER }));
    h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, stats: { floorPrice: 1.2 } }));
    h.api.routes.set(`POST /v1/bids/${bidId}/accept-data`, () => ({
      bidId, kind: 'item', to: SEAPORT_ADDRESS, value: '0', method: 'fulfillBasicOrder_efficient_6GL6yc',
      amounts: { offerWei: '1000000000000000000', feeWei: '10000000000000000', royaltyWei: '50000000000000000', sellerNetWei: '940000000000000000' },
      approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
      basicOrderParameters: vector.basicOrderParameters,
    }));
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId, tokenId: '1' });
    expect(preview.isError).toBe(true);
    expect(preview.text).toContain('This collection blocks transfers through the OpenSea conduit, so the offer cannot be accepted here.');
  });

  it('refuses a permission made out to another wallet before anything is sent', async () => {
    const h = zoneAcceptHarness(null);
    setupZoneAccept(h, [withPermission(splice(ITEM.permission.extraData, FULFILLER_AT, OTHER.slice(2)))]);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    expect(preview.isError).toBe(true);
    expect(preview.text).toContain('signed zone permission is not for this wallet');
    expect(h.chain.sent).toHaveLength(0);
  });

  it('after a quick approval sends the permission fetched at execute, without fetching again', async () => {
    const h = zoneAcceptHarness(20);
    setupZoneAccept(h);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    expect(preview.text).toContain('First a one-time approval');
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    expect(h.chain.sent.map(tx => tx.to)).toEqual([COLLECTION, SEAPORT_ADDRESS]);
    expect(h.chain.sent[1]!.data).toBe(ITEM.accept.sentCalldata);
    expect(acceptDataRequests(h)).toHaveLength(2);
  });

  it('fetches the accept data again when the permission runs out within a minute after the approval, and sends the fresh one', async () => {
    const h = zoneAcceptHarness(ITEM.permission.expiration - NOW - 30);
    setupZoneAccept(h, [() => acceptData(ITEM), () => acceptData(ITEM), withPermission(FRESH_PERMISSION)]);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(false);
    expect(acceptDataRequests(h)).toHaveLength(3);
    const sent = h.chain.sent[1]!.data;
    expect(sent).toContain(FRESH_PERMISSION.slice(2));
    expect(sent).not.toContain(ITEM.permission.extraData.slice(2));
  });

  it('never sends an expired permission: the approval went out, the sale did not', async () => {
    const h = zoneAcceptHarness(ITEM.permission.expiration - NOW + 5);
    setupZoneAccept(h);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('signed zone permission has expired');
    expect(h.chain.sent.map(tx => tx.to)).toEqual([COLLECTION]);
  });

  it('refuses when the refreshed accept data no longer passes the guard', async () => {
    const h = zoneAcceptHarness(120);
    const cheaper = () => {
      const data = acceptData(ITEM);
      set(data, 'amounts.sellerNetWei', '930000000000000000');
      return data;
    };
    setupZoneAccept(h, [() => acceptData(ITEM), () => acceptData(ITEM), cheaper]);
    const preview = await h.call('preview_accept_offer', { chainId: 1, bidId: ACCEPT_BID, tokenId: '1' });
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('seller net does not add up');
    expect(acceptDataRequests(h)).toHaveLength(3);
    expect(h.chain.sent.map(tx => tx.to)).toEqual([COLLECTION]);
  });
});

describe('cancelling a zone offer', () => {
  it('rebuilds the zone order from its components, hashes it to the bidId and cancels it as is', () => {
    const target = prepareSeaportCancel(`oswiki-${COLL.orderHash}`, COLL.parameters, zoneVectors.signer);
    expect(target.orderHash).toBe(COLL.orderHash);
    expect([target.components.zone, target.components.orderType]).toEqual([SIGNED_ZONE_ADDRESS, 2]);
    expect(encodeSeaportCancel([target.components]).endsWith(OSWIKI_DOMAIN_TAG.slice(2))).toBe(true);
    expect(() => prepareSeaportCancel(`oswiki-${COLL.orderHash}`, { ...COLL.parameters, orderType: 0 }, zoneVectors.signer)).toThrow('does not match its order hash');
  });
});

describe('fixture isolation', () => {
  it('no case leaked a mutation into the zone vectors', () => {
    expect(JSON.stringify(zoneVectors)).toBe(PRISTINE);
  });
});
