import { decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { MATCH_ADVANCED_ORDERS_ABI, OSWIKI_DOMAIN_TAG } from '../src/abi.js';
import { ZERO_ADDRESS } from '../src/constants.js';
import {
  assertSellBatch,
  buildSellBatchCall,
  encodeSellBatch,
  isSellBatchStale,
  isSellBatchUnchanged,
  SELL_BATCH_MAX_FILLS,
  sellBatchCounterMakers,
  SellBatchGuardError,
  sellBatchShown,
  type SellBatchData,
  type SellBatchExpectation,
} from '../src/seaport/sell-batch.js';
import { hashOrderComponents } from '../src/seaport/sign.js';
import {
  matchCallOf,
  openSeaCollectionFill,
  rebuildSellBatch,
  rehashSellFill,
  SB_BIDDER,
  SB_CONTRACT,
  SB_NOW,
  SB_SELLER,
  sellBatchData,
  sellBatchExpectation,
  sellBatchVectors,
  sellFillBid,
  sellFillMirror,
  type WireBatch,
  type WireFill,
} from './sell-batch-helpers.js';

const OTHER = '0x00000000000000000000000000000000000000aa';
const ZERO_KEY = `0x${'00'.repeat(32)}`;
const OSWIKI_ITEM = 0;
const OPENSEA_ITEM = 1;
const OSWIKI_COLLECTION = 2;
const PRISTINE = JSON.stringify(sellBatchVectors);

function reasonOf(data: unknown, expected: SellBatchExpectation): string {
  try {
    assertSellBatch(data as SellBatchData, expected);
  } catch (err) {
    expect(err).toBeInstanceOf(SellBatchGuardError);
    return (err as SellBatchGuardError).reason;
  }
  throw new Error('the guard accepted the tampered batch');
}

describe('assertSellBatch: the pinned mixed batch', () => {
  it('passes and the locally built call encodes to the pinned calldata', () => {
    const guarded = assertSellBatch(sellBatchData(), sellBatchExpectation());
    const calldata = encodeSellBatch(guarded);

    expect(calldata).toBe(sellBatchVectors.expected.calldata);
    expect(sellBatchVectors.domainTag).toBe(OSWIKI_DOMAIN_TAG);
    expect(calldata.endsWith(OSWIKI_DOMAIN_TAG.slice(2))).toBe(true);

    const [orders, resolvers, fulfillments, recipient] = decodeFunctionData({ abi: MATCH_ADVANCED_ORDERS_ABI, data: calldata.slice(0, -8) as Hex }).args;
    expect(orders.map(order => order.parameters.offerer.toLowerCase())).toEqual([SB_BIDDER, sellBatchVectors.openSea.item.maker, SB_BIDDER, SB_SELLER, SB_SELLER, SB_SELLER]);
    expect(orders.slice(3).map(order => order.parameters.offer[0]!.identifierOrCriteria)).toEqual([201n, 200n, 205n]);
    expect(orders.slice(3).every(order => order.signature === '0x' && order.parameters.conduitKey === sellBatchVectors.openSeaConduitKey)).toBe(true);
    expect(resolvers).toEqual([{ orderIndex: 2n, side: 1, index: 0n, identifier: 205n, criteriaProof: [] }]);
    expect(fulfillments).toHaveLength(11);
    expect(recipient.toLowerCase()).toBe(SB_SELLER);
  });

  it('returns what the card shows per token, the sums and the approval operator', () => {
    const guarded = assertSellBatch(sellBatchData(), sellBatchExpectation());

    expect(guarded.fills.map(fill => [fill.tokenId.toString(), fill.book, fill.kind, fill.bidId, fill.maker])).toEqual([
      ['201', 'oswiki', 'item', sellBatchVectors.offers.item.bidId, SB_BIDDER],
      ['200', 'opensea', 'item', `opensea-${sellBatchVectors.openSea.item.orderHash}`, sellBatchVectors.openSea.item.maker],
      ['205', 'oswiki', 'collection', sellBatchVectors.offers.collection.bidId, SB_BIDDER],
    ]);
    expect(guarded.fills[OSWIKI_ITEM]!.amounts).toEqual({
      offerWei: 1000000000000000000n,
      oswikiFeeWei: 10000000000000000n,
      royaltyWei: 50000000000000000n,
      otherFeesWei: 0n,
      sellerNetWei: 940000000000000000n,
    });
    expect(guarded.fills[OPENSEA_ITEM]!.amounts).toEqual({
      offerWei: 789000000000000000n,
      oswikiFeeWei: 0n,
      royaltyWei: 0n,
      otherFeesWei: 7890000000000000n,
      sellerNetWei: 781110000000000000n,
    });
    expect(guarded.amounts).toEqual({
      offerWei: 2689000000000000000n,
      oswikiFeeWei: 19000000000000000n,
      royaltyWei: 95000000000000000n,
      otherFeesWei: 7890000000000000n,
      sellerNetWei: 2567110000000000000n,
    });
    expect(guarded.fills.map(fill => fill.expiresAt)).toEqual([1791882100, sellBatchVectors.openSea.item.expected.extraDataExpiresAt, 1791882100]);
    expect(guarded.expiresAt).toBe(sellBatchVectors.openSea.item.expected.extraDataExpiresAt);
    expect(guarded).toMatchObject({ seller: SB_SELLER, contract: SB_CONTRACT, currency: sellBatchVectors.currency, operator: sellBatchVectors.openSeaConduit });
  });

  it('builds one seller order per token, each with its own pinned hash', () => {
    const guarded = assertSellBatch(sellBatchData(), sellBatchExpectation());
    const hashes = Object.fromEntries(guarded.fills.map((fill) => {
      const { totalOriginalConsiderationItems: _total, ...components } = fill.mirror.parameters;
      return [fill.tokenId.toString(), hashOrderComponents({ ...components, counter: 0n })];
    }));
    expect(hashes).toEqual(sellBatchVectors.mirror.orderHashes);
    expect(new Set(Object.values(hashes)).size).toBe(3);
  });

  it('accepts a quote that fills only some of the requested tokens, and an OSWiki-only quote', () => {
    const partial = assertSellBatch(sellBatchData(), sellBatchExpectation({ tokenIds: ['201', '999', '200', '205'] }));
    expect(partial.fills).toHaveLength(3);

    const data = sellBatchData();
    data.fills.splice(OPENSEA_ITEM, 1);
    const oswikiOnly = assertSellBatch(rebuildSellBatch(data), sellBatchExpectation());
    expect(oswikiOnly.fills.map(fill => fill.book)).toEqual(['oswiki', 'oswiki']);
    expect(oswikiOnly.amounts.otherFeesWei).toBe(0n);
    expect(oswikiOnly.expiresAt).toBe(1791882100);
    expect(oswikiOnly.call.criteriaResolvers).toEqual([{ orderIndex: 1n, side: 1, index: 0n, identifier: 205n, criteriaProof: [] }]);
  });

  it('lists the OSWiki makers whose live counter the caller has to read', () => {
    const data = sellBatchData();
    expect(sellBatchCounterMakers(data)).toEqual([SB_BIDDER]);
    expect(sellBatchCounterMakers({ fills: null })).toEqual([]);
    expect(sellBatchCounterMakers({ fills: [null, 7, { book: 'opensea', maker: 'nope' }] })).toEqual([]);
    data.fills[OSWIKI_ITEM]!.maker = 'nope';
    expect(() => sellBatchCounterMakers(data)).toThrow(SellBatchGuardError);
  });
});

describe('assertSellBatch: one tamper per check', () => {
  type Tamper = [label: string, reason: string, tamper: (data: WireBatch) => void, extra?: Partial<SellBatchExpectation>];

  const rejects = (cases: Tamper[]) => it.each(cases)('refuses %s', (_label, reason, tamper, extra) => {
    const data = sellBatchData();
    tamper(data);
    expect(reasonOf(data, sellBatchExpectation(extra ?? {}))).toBe(reason);
  });

  describe('the call', () => {
    rejects([
      ['another call target', 'call target', (d) => { d.to = OTHER; }],
      ['native value', 'value', (d) => { d.value = '1'; }],
      ['another method', 'method', (d) => { d.method = 'fulfillAvailableAdvancedOrders'; }],
      ['a recipient other than the seller', 'recipient', (d) => { d.recipient = OTHER; }],
      ['a quote for another wallet', 'recipient', () => undefined, { seller: OTHER }],
      ['another currency', 'currency', (d) => { d.currency.address = '0x48b62137edfa95a428d35c09e44256a739f6b557'; }],
      ['currency decimals other than 18', 'currency', (d) => { d.currency.decimals = 6; }],
      ['the wrapped native of another chain', 'currency', () => undefined, { chainId: 33139 }],
      ['an unsupported chain', 'unsupported chain', () => undefined, { chainId: 10 }],
      ['an approval operator other than the OpenSea conduit', 'approvals', (d) => { d.approvals.nft.operator = sellBatchVectors.seaport; }],
      ['an approval for another collection', 'approvals', (d) => { d.approvals.nft.token = OTHER; }],
      ['a fulfiller conduit key other than the OpenSea key', 'conduit', (d) => { d.fulfillerConduitKey = ZERO_KEY; }],
    ]);

    it.each([[null], ['batch'], [undefined], [42]])('refuses an answer that is not an object (%s)', (answer) => {
      expect(reasonOf(answer, sellBatchExpectation())).toBe('malformed data');
    });

    it('refuses an empty object and junk in place of the lists', () => {
      expect(reasonOf({}, sellBatchExpectation())).toBe('call target');
      expect(reasonOf({ ...sellBatchData(), fills: 'none' }, sellBatchExpectation())).toBe('fill count');
      expect(reasonOf({ ...sellBatchData(), fills: [7] }, sellBatchExpectation())).toBe('token was not requested');
      expect(reasonOf({ ...sellBatchData(), currency: null }, sellBatchExpectation())).toBe('currency');
      expect(reasonOf({ ...sellBatchData(), approvals: { nft: null } }, sellBatchExpectation())).toBe('approvals');
      expect(reasonOf({ ...sellBatchData(), match: 'call' }, sellBatchExpectation())).toBe('match call missing');
      expect(reasonOf({ ...sellBatchData(), amounts: null }, sellBatchExpectation())).toBe('amounts.offerWei is not a uint');
    });
  });

  describe('the fills against the request', () => {
    rejects([
      ['a fill for a token that was not requested', 'token was not requested', () => undefined, { tokenIds: ['201', '200'] }],
      ['a token id in another spelling', 'token was not requested', (d) => { d.fills[OSWIKI_COLLECTION]!.tokenId = '0205'; }],
      ['a token sold twice', 'duplicate token or order', (d) => {
        d.fills[OSWIKI_COLLECTION]!.tokenId = '201';
        d.fills[OSWIKI_COLLECTION]!.criteriaResolvers[0]!.identifier = '201';
        sellFillMirror(d, OSWIKI_COLLECTION).offer[0]!.identifierOrCriteria = '201';
        rebuildSellBatch(d);
      }],
      ['a fill of a foreign collection', 'token 201: consideration is not this collection', (d) => {
        sellFillBid(d, OSWIKI_ITEM).consideration[0]!.token = OTHER;
        sellFillMirror(d, OSWIKI_ITEM).offer[0]!.token = OTHER;
        rebuildSellBatch(d);
      }],
      ['an OpenSea fill of a foreign collection', 'token 200: nft leg', (d) => {
        sellFillBid(d, OPENSEA_ITEM).consideration[0]!.token = OTHER;
        rehashSellFill(d.fills[OPENSEA_ITEM]!);
        rebuildSellBatch(d);
      }],
      ['more than 20 fills', 'fill count', (d) => {
        d.fills = Array.from({ length: SELL_BATCH_MAX_FILLS + 1 }, () => structuredClone(d.fills[OSWIKI_COLLECTION]!));
      }],
      ['no fill at all', 'fill count', (d) => { d.fills = []; }],
      ['a request above the cap', 'request', () => undefined, { tokenIds: Array.from({ length: SELL_BATCH_MAX_FILLS + 1 }, (_, i) => String(200 + i)) }],
      ['a request naming a token twice', 'request', () => undefined, { tokenIds: ['201', '200', '205', '201'] }],
      ['a request with a hex token id', 'request', () => undefined, { tokenIds: ['201', '200', '205', '0xc9'] }],
      ['an unknown book', 'token 201: unknown book', (d) => { (d.fills[OSWIKI_ITEM] as { book: string }).book = 'blur'; }],
      ['a trait offer in the OSWiki book', 'token 201: offer kind', (d) => { d.fills[OSWIKI_ITEM]!.kind = 'criteria'; }],
      ['an unknown kind in the OpenSea book', 'token 200: offer kind', (d) => { (d.fills[OPENSEA_ITEM] as { kind: string }).kind = 'bundle'; }],
      ['a maker that is not an address', 'token 201: maker is not an address', (d) => { d.fills[OSWIKI_ITEM]!.maker = 'nope'; }],
      ['an empty fill', 'token was not requested', (d) => { (d as { fills: unknown }).fills = [null]; }],
      ['a fill without its signed order', 'token 201: Invalid order parameters', (d) => { delete (d.fills[OSWIKI_ITEM] as Partial<WireFill>).advancedOrder; }],
      ['an OpenSea fill without its signed order', 'token 200: offer parameters missing', (d) => { delete (d.fills[OPENSEA_ITEM] as Partial<WireFill>).advancedOrder; }],
    ]);
  });

  describe('the OSWiki bid', () => {
    rejects([
      ['a bid with a zone', 'token 201: zone must be 0', (d) => { sellFillBid(d, OSWIKI_ITEM).zone = OTHER; rebuildSellBatch(d); }],
      ['a bid with a conduit key', 'token 201: offer conduitKey must be 0', (d) => { sellFillBid(d, OSWIKI_ITEM).conduitKey = sellBatchVectors.openSeaConduitKey; rebuildSellBatch(d); }],
      ['a bid that fills partially', 'token 201: orderType must be FULL_OPEN', (d) => { sellFillBid(d, OSWIKI_ITEM).orderType = 1; rebuildSellBatch(d); }],
      ['a bid from another maker than named', 'token 201: offerer is not the bid maker', (d) => { d.fills[OSWIKI_ITEM]!.maker = OTHER; }, { counters: { [SB_BIDDER]: 0n, [OTHER]: 0n } }],
      ['the seller\'s own bid', 'token 201: own offer', (d) => { d.recipient = SB_BIDDER; }, { seller: SB_BIDDER }],
      ['a bid for another token', 'token 201: offer is for another token', (d) => { sellFillBid(d, OSWIKI_ITEM).consideration[0]!.identifierOrCriteria = '202'; rebuildSellBatch(d); }],
      ['a moved bidder counter', 'token 201: order does not hash to this offer', () => undefined, { counters: { [SB_BIDDER]: 1n } }],
      ['no live counter for the bidder', 'token 201: live counter missing', () => undefined, { counters: {} }],
      ['a bid that does not hash to its bidId', 'token 201: order does not hash to this offer', (d) => { sellFillBid(d, OSWIKI_ITEM).salt = '1'; rebuildSellBatch(d); }],
      ['another bidId', 'token 201: order does not hash to this offer', (d) => { d.fills[OSWIKI_ITEM]!.bidId = `oswiki-0x${'ab'.repeat(32)}`; }],
      ['another order hash than the bid\'s', 'token 201: order hash', (d) => { d.fills[OSWIKI_ITEM]!.orderHash = `0x${'ab'.repeat(32)}`; }],
      ['a counter other than the live one', 'token 201: order hash', (d) => { d.fills[OSWIKI_ITEM]!.counter = '1'; }],
      ['an unsigned bid', 'token 201: missing bid signature', (d) => { d.fills[OSWIKI_ITEM]!.advancedOrder.signature = '0x'; rebuildSellBatch(d); }],
      ['a bid filled in part', 'token 201: orders must fill whole', (d) => { d.fills[OSWIKI_ITEM]!.advancedOrder.denominator = 2; rebuildSellBatch(d); }],
      ['a bid with extraData', 'token 201: zone-0 orders carry no extraData', (d) => { d.fills[OSWIKI_ITEM]!.advancedOrder.extraData = '0x01'; rebuildSellBatch(d); }],
      ['an ERC-1155 item offer', 'token 201: ERC-721 only', (d) => {
        sellFillBid(d, OSWIKI_ITEM).consideration[0]!.itemType = 3;
        sellFillMirror(d, OSWIKI_ITEM).offer[0]!.itemType = 3;
        rehashSellFill(d.fills[OSWIKI_ITEM]!);
        rebuildSellBatch(d);
      }],
      ['a bid that has run out', 'token 201: expiry', (d) => {
        sellFillBid(d, OSWIKI_ITEM).endTime = String(SB_NOW);
        d.fills[OSWIKI_ITEM]!.expiresAt = SB_NOW;
        rehashSellFill(d.fills[OSWIKI_ITEM]!);
        rebuildSellBatch(d);
      }],
    ]);
  });

  describe('the seller mirror of an OSWiki pair', () => {
    const lowered = (BigInt(sellBatchVectors.offers.item.amounts.sellerNetWei) - 1n).toString();
    rejects([
      ['a mirror that pays the seller less than shown', 'token 201: mirror must ask exactly the seller net', (d) => {
        Object.assign(sellFillMirror(d, OSWIKI_ITEM).consideration[0]!, { startAmount: lowered, endAmount: lowered });
        rebuildSellBatch(d);
      }],
      ['a mirror that pays someone else', 'token 201: mirror must ask exactly the seller net', (d) => { sellFillMirror(d, OSWIKI_ITEM).consideration[0]!.recipient = OTHER; rebuildSellBatch(d); }],
      ['a mirror paid in another currency', 'token 201: mirror must ask exactly the seller net', (d) => { sellFillMirror(d, OSWIKI_ITEM).consideration[0]!.token = OTHER; rebuildSellBatch(d); }],
      ['a mirror with a second payment leg', 'token 201: mirror must ask exactly the seller net', (d) => {
        const mirror = sellFillMirror(d, OSWIKI_ITEM);
        mirror.consideration.push({ ...mirror.consideration[0]!, startAmount: '1', endAmount: '1', recipient: OTHER });
        mirror.totalOriginalConsiderationItems = 2;
        rebuildSellBatch(d);
      }],
      ['a mirror that offers another token', 'token 201: mirror must offer exactly this NFT', (d) => { sellFillMirror(d, OSWIKI_ITEM).offer[0]!.identifierOrCriteria = '202'; rebuildSellBatch(d); }],
      ['a mirror that offers a second NFT', 'token 201: mirror must offer exactly this NFT', (d) => {
        const mirror = sellFillMirror(d, OSWIKI_ITEM);
        mirror.offer.push({ ...mirror.offer[0]!, identifierOrCriteria: '202' });
        rebuildSellBatch(d);
      }],
      ['a mirror from another wallet', 'token 201: mirror offerer is not you', (d) => { sellFillMirror(d, OSWIKI_ITEM).offerer = OTHER; rebuildSellBatch(d); }],
      ['a mirror through another conduit', 'token 201: mirror conduitKey must be the OpenSea key', (d) => { sellFillMirror(d, OSWIKI_ITEM).conduitKey = ZERO_KEY; rebuildSellBatch(d); }],
      ['a mirror with a zone', 'token 201: mirror must be zone 0, FULL_OPEN', (d) => { sellFillMirror(d, OSWIKI_ITEM).zone = OTHER; rebuildSellBatch(d); }],
      ['a mirror that has run out', 'token 201: mirror is outside its time window', (d) => { sellFillMirror(d, OSWIKI_ITEM).endTime = String(SB_NOW); rebuildSellBatch(d); }],
      ['a mirror that starts later', 'token 201: mirror is outside its time window', (d) => { sellFillMirror(d, OSWIKI_ITEM).startTime = String(SB_NOW + 301); rebuildSellBatch(d); }],
      ['a mirror that carries a signature', 'token 201: mirror must be unsigned', (d) => { d.fills[OSWIKI_ITEM]!.mirrorOrder.signature = '0x1234'; rebuildSellBatch(d); }],
    ]);
  });

  describe('resolvers and fulfillments of an OSWiki pair', () => {
    rejects([
      ['a fee leg routed from the seller\'s mirror', 'token 201: unexpected fulfillments', (d) => { d.fills[OSWIKI_ITEM]!.fulfillments[2]!.offerComponents[0]!.orderIndex = 1; rebuildSellBatch(d); }],
      ['the seller payment routed to a fee leg', 'token 201: unexpected fulfillments', (d) => { d.fills[OSWIKI_ITEM]!.fulfillments[1]!.considerationComponents[0] = { orderIndex: 0, itemIndex: 1 }; rebuildSellBatch(d); }],
      ['an extra fulfillment', 'token 201: unexpected fulfillments', (d) => {
        d.fills[OSWIKI_ITEM]!.fulfillments.push(structuredClone(d.fills[OSWIKI_ITEM]!.fulfillments[1]!));
        rebuildSellBatch(d);
      }],
      ['a missing fulfillment', 'token 201: unexpected fulfillments', (d) => { d.fills[OSWIKI_ITEM]!.fulfillments.pop(); rebuildSellBatch(d); }],
      ['a merged fulfillment', 'token 201: unexpected fulfillments', (d) => { d.fills[OSWIKI_ITEM]!.fulfillments[2]!.considerationComponents.push({ orderIndex: 0, itemIndex: 2 }); rebuildSellBatch(d); }],
      ['a resolver on an item offer', 'token 201: item offers take no criteria resolver', (d) => {
        d.fills[OSWIKI_ITEM]!.criteriaResolvers = [{ orderIndex: 0, side: 1, index: 0, identifier: '201', criteriaProof: [] }];
        rebuildSellBatch(d);
      }],
      ['a collection resolver with a proof', 'token 205: unexpected criteria resolver', (d) => { d.fills[OSWIKI_COLLECTION]!.criteriaResolvers[0]!.criteriaProof = [ZERO_KEY]; rebuildSellBatch(d); }],
      ['a collection resolver for another token', 'token 205: unexpected criteria resolver', (d) => { d.fills[OSWIKI_COLLECTION]!.criteriaResolvers[0]!.identifier = '201'; rebuildSellBatch(d); }],
      ['a collection resolver on the offer side', 'token 205: unexpected criteria resolver', (d) => { d.fills[OSWIKI_COLLECTION]!.criteriaResolvers[0]!.side = 0; rebuildSellBatch(d); }],
      ['a collection offer without its resolver', 'token 205: exactly one criteria resolver required', (d) => { d.fills[OSWIKI_COLLECTION]!.criteriaResolvers = []; rebuildSellBatch(d); }],
    ]);
  });

  describe('the OpenSea pair', () => {
    rejects([
      ['an OpenSea order under another bidId', 'token 200: order hash', (d) => { d.fills[OPENSEA_ITEM]!.bidId = `opensea-0x${'ab'.repeat(32)}`; }],
      ['an OpenSea order under an OSWiki bidId', 'token 200: order hash', (d) => { d.fills[OPENSEA_ITEM]!.bidId = `oswiki-${d.fills[OPENSEA_ITEM]!.orderHash}`; }],
      ['an OpenSea maker other than the offerer', 'token 200: maker', (d) => { d.fills[OPENSEA_ITEM]!.maker = OTHER; }],
      ['the seller\'s own OpenSea offer', 'token 200: own offer', (d) => {
        sellFillBid(d, OPENSEA_ITEM).offerer = SB_SELLER;
        d.fills[OPENSEA_ITEM]!.maker = SB_SELLER;
        rehashSellFill(d.fills[OPENSEA_ITEM]!);
        rebuildSellBatch(d);
      }],
      ['an OpenSea seller order paying someone else', 'token 200: seller order payment', (d) => { sellFillMirror(d, OPENSEA_ITEM).consideration[0]!.recipient = OTHER; rebuildSellBatch(d); }],
      ['an OpenSea seller order asking more than the offer pays', 'token 200: seller order asks more than the offer pays', (d) => {
        const leg = sellFillMirror(d, OPENSEA_ITEM).consideration[0]!;
        leg.startAmount = (BigInt(leg.startAmount as string) + 1n).toString();
        leg.endAmount = leg.startAmount;
        rebuildSellBatch(d);
      }],
      ['an OpenSea seller order for another token', 'token 200: seller order item', (d) => { sellFillMirror(d, OPENSEA_ITEM).offer[0]!.identifierOrCriteria = '202'; rebuildSellBatch(d); }],
      ['an OpenSea seller order through Seaport instead of the conduit', 'token 200: seller order conduit', (d) => { sellFillMirror(d, OPENSEA_ITEM).conduitKey = ZERO_KEY; rebuildSellBatch(d); }],
      ['an OpenSea fee leg routed from the seller order', 'token 200: fulfillment routing', (d) => { d.fills[OPENSEA_ITEM]!.fulfillments[1]!.offerComponents = [{ orderIndex: 1, itemIndex: 0 }]; rebuildSellBatch(d); }],
      ['an OpenSea pair without the fee route', 'token 200: fulfillment count', (d) => { d.fills[OPENSEA_ITEM]!.fulfillments.splice(1, 1); rebuildSellBatch(d); }],
      ['a resolver on an OpenSea item offer', 'token 200: unexpected resolver', (d) => {
        d.fills[OPENSEA_ITEM]!.criteriaResolvers = [{ orderIndex: 0, side: 1, index: 0, identifier: '200', criteriaProof: [] }];
        rebuildSellBatch(d);
      }],
      ['a zone authorization for another wallet', 'token 200: zone authorization', (d) => {
        const order = d.fills[OPENSEA_ITEM]!.advancedOrder;
        order.extraData = order.extraData.replace(SB_SELLER.slice(2), 'ab'.repeat(20));
        rebuildSellBatch(d);
      }],
      ['a zone authorization about to run out', 'token 200: zone authorization expired', () => undefined, { nowSeconds: sellBatchVectors.openSea.item.expected.extraDataExpiresAt - 20 }],
    ]);
  });

  describe('OpenSea orders outside what the signer pins', () => {
    rejects([
      ['a restricted OpenSea offer outside OpenSea\'s SignedZone', 'token 200: zone', (d) => {
        sellFillBid(d, OPENSEA_ITEM).zone = OTHER;
        rehashSellFill(d.fills[OPENSEA_ITEM]!);
        rebuildSellBatch(d);
      }],
      ['a contract order served as an OpenSea offer', 'token 200: contract order', (d) => {
        sellFillBid(d, OPENSEA_ITEM).orderType = 4;
        rehashSellFill(d.fills[OPENSEA_ITEM]!);
        rebuildSellBatch(d);
      }],
    ]);

    it('lets an open OpenSea offer through whatever its zone field says', () => {
      const data = sellBatchData();
      const bid = sellFillBid(data, OPENSEA_ITEM);
      bid.orderType = 0;
      bid.zone = ZERO_ADDRESS;
      data.fills[OPENSEA_ITEM]!.expiresAt = Number(bid.endTime);
      rehashSellFill(data.fills[OPENSEA_ITEM]!);
      const guarded = assertSellBatch(rebuildSellBatch(data), sellBatchExpectation());
      expect(guarded.fills[OPENSEA_ITEM]!.order.parameters.orderType).toBe(0);
      expect(guarded.expiresAt).toBe(Number(bid.endTime));
    });
  });

  describe('fee and royalty caps of an OSWiki bid', () => {
    const repriced = (feeWei: bigint, royaltyWei: bigint) => (d: WireBatch) => {
      const fill = d.fills[OSWIKI_ITEM]!;
      const net = (10n ** 18n - feeWei - royaltyWei).toString();
      const bid = sellFillBid(d, OSWIKI_ITEM);
      Object.assign(bid.consideration[1]!, { startAmount: feeWei.toString(), endAmount: feeWei.toString() });
      Object.assign(bid.consideration[2]!, { startAmount: royaltyWei.toString(), endAmount: royaltyWei.toString() });
      Object.assign(sellFillMirror(d, OSWIKI_ITEM).consideration[0]!, { startAmount: net, endAmount: net });
      Object.assign(fill.amounts, { oswikiFeeWei: feeWei.toString(), royaltyWei: royaltyWei.toString(), sellerNetWei: net });
      rehashSellFill(fill);
      rebuildSellBatch(d);
    };
    rejects([
      ['an OSWiki fee above 1%', 'token 201: fee too high', repriced(2n * 10n ** 16n, 5n * 10n ** 16n)],
      ['a royalty above 25%', 'token 201: royalty too high', repriced(10n ** 16n, 26n * 10n ** 16n)],
    ]);

    it('accepts the same repricing inside the caps', () => {
      const data = sellBatchData();
      repriced(10n ** 16n, 25n * 10n ** 16n)(data);
      expect(assertSellBatch(data, sellBatchExpectation()).fills[OSWIKI_ITEM]!.amounts.sellerNetWei).toBe(74n * 10n ** 16n);
    });
  });

  describe('offers used more than once', () => {
    rejects([
      ['an OSWiki offer filled twice', 'duplicate token or order', (d) => {
        const again = structuredClone(d.fills[OSWIKI_COLLECTION]!);
        again.tokenId = '201';
        again.criteriaResolvers[0]!.identifier = '201';
        again.mirrorOrder.parameters.offer[0]!.identifierOrCriteria = '201';
        d.fills[OSWIKI_ITEM] = again;
        rebuildSellBatch(d);
      }],
      ['an OpenSea order filled beyond 1/1 across fills', 'duplicate token or order', (d) => {
        d.fills = ['201', '200', '205'].map(tokenId => openSeaCollectionFill(tokenId, 2));
        rebuildSellBatch(d);
      }],
      ['a full OpenSea order filled twice', 'duplicate token or order', (d) => {
        d.fills = ['201', '200'].map(tokenId => openSeaCollectionFill(tokenId, 1));
        rebuildSellBatch(d);
      }],
    ]);

    it('lets one multi-unit OpenSea offer take several tokens up to its size', () => {
      const data = sellBatchData();
      data.fills = [openSeaCollectionFill('201', 2), openSeaCollectionFill('200', 2), data.fills[OSWIKI_COLLECTION]!];
      const guarded = assertSellBatch(rebuildSellBatch(data), sellBatchExpectation());

      expect(guarded.fills[0]!.orderHash).toBe(guarded.fills[1]!.orderHash);
      expect(guarded.fills.map(fill => [fill.book, fill.order.numerator, fill.order.denominator])).toEqual([
        ['opensea', 1n, 2n],
        ['opensea', 1n, 2n],
        ['oswiki', 1n, 1n],
      ]);
      expect(guarded.amounts.sellerNetWei).toBe(781110000000000000n * 2n + 846000000000000000n);
    });
  });

  describe('the API match call', () => {
    rejects([
      ['a match call that differs from the local build', 'match call', (d) => { d.match.fulfillments.reverse(); }],
      ['a match call with the pairs in another order', 'match call', (d) => { d.match = matchCallOf([...d.fills].reverse(), d.recipient); }],
      ['a match call with one more order', 'match call', (d) => { d.match.orders.push(structuredClone(d.match.orders[0]!)); }],
      ['a match call with another signature', 'match call', (d) => { d.match.orders[0]!.signature = `0x${'11'.repeat(65)}`; }],
      ['a match call resolving another token', 'match call', (d) => { d.match.criteriaResolvers[0]!.identifier = '201'; }],
      ['a match call delivering to someone else', 'match recipient', (d) => { d.match.recipient = OTHER; }],
      ['a missing match call', 'match call missing', (d) => { delete (d as Partial<WireBatch>).match; }],
      ['a match call without its orders', 'match orders missing', (d) => { delete (d.match as Partial<WireBatch['match']>).orders; }],
    ]);
  });

  describe('amounts and expiry', () => {
    const plusOne = (value: string) => (BigInt(value) + 1n).toString();
    rejects([
      ['an OSWiki seller net that does not add up', 'token 201: seller net does not add up', (d) => { d.fills[OSWIKI_ITEM]!.amounts.sellerNetWei = plusOne(d.fills[OSWIKI_ITEM]!.amounts.sellerNetWei); }],
      ['an OSWiki fee other than the bid\'s fee leg', 'token 201: fee or royalty does not match the quote', (d) => { d.fills[OSWIKI_ITEM]!.amounts.oswikiFeeWei = '20000000000000000'; }],
      ['a royalty other than the bid\'s royalty leg', 'token 201: fee or royalty does not match the quote', (d) => { d.fills[OSWIKI_ITEM]!.amounts.royaltyWei = '40000000000000000'; }],
      ['an OSWiki offer amount other than the bid\'s', 'token 201: offer amount mismatch', (d) => { d.fills[OSWIKI_ITEM]!.amounts.offerWei = plusOne(d.fills[OSWIKI_ITEM]!.amounts.offerWei); }],
      ['other fees on an OSWiki fill', 'token 201: amounts', (d) => { d.fills[OSWIKI_ITEM]!.amounts.otherFeesWei = '1'; }],
      ['an OSWiki fee on an OpenSea fill', 'token 200: amounts', (d) => { d.fills[OPENSEA_ITEM]!.amounts.oswikiFeeWei = '1'; }],
      ['a royalty on an OpenSea fill', 'token 200: amounts', (d) => { d.fills[OPENSEA_ITEM]!.amounts.royaltyWei = '1'; }],
      ['an overstated OpenSea seller net', 'token 200: amounts', (d) => { d.fills[OPENSEA_ITEM]!.amounts.sellerNetWei = plusOne(d.fills[OPENSEA_ITEM]!.amounts.sellerNetWei); }],
      ['understated OpenSea fees', 'token 200: amounts', (d) => { d.fills[OPENSEA_ITEM]!.amounts.otherFeesWei = '1'; }],
      ['an amount that is not a decimal string', 'token 201: amounts.offerWei is not a uint', (d) => { d.fills[OSWIKI_ITEM]!.amounts.offerWei = '0x10'; }],
      ['a fill without amounts', 'token 201: amounts.offerWei is not a uint', (d) => { delete (d.fills[OSWIKI_ITEM] as Partial<WireFill>).amounts; }],
      ['a fill expiry other than the orders\'', 'token 201: expiry', (d) => { d.fills[OSWIKI_ITEM]!.expiresAt += 1; }],
      ['a batch expiry other than the earliest fill\'s', 'expiry', (d) => { d.expiresAt += 1; }],
      ['a missing sum', 'amounts.sellerNetWei is not a uint', (d) => { delete (d.amounts as Partial<WireBatch['amounts']>).sellerNetWei; }],
    ]);

    it.each(['offerWei', 'oswikiFeeWei', 'royaltyWei', 'otherFeesWei', 'sellerNetWei'] as const)('refuses a %s sum that is not the sum of the fills', (field) => {
      const data = sellBatchData();
      data.amounts[field] = plusOne(data.amounts[field]);
      expect(reasonOf(data, sellBatchExpectation())).toBe('totals');
    });
  });

  it('carries the reason and says that nothing was sent', () => {
    const data = sellBatchData();
    data.value = '1';
    const run = () => assertSellBatch(data, sellBatchExpectation());
    expect(run).toThrow(SellBatchGuardError);
    expect(run).toThrow('Sale into offers rejected: value. Nothing was sent.');
  });
});

describe('buildSellBatchCall', () => {
  it('builds one pair alone, for isolating a failing pair', () => {
    const guarded = assertSellBatch(sellBatchData(), sellBatchExpectation());
    const alone = buildSellBatchCall([guarded.fills[OSWIKI_COLLECTION]!], guarded.seller);

    expect(alone.orders).toEqual([guarded.fills[OSWIKI_COLLECTION]!.order, guarded.fills[OSWIKI_COLLECTION]!.mirror]);
    expect(alone.criteriaResolvers).toEqual([{ orderIndex: 0n, side: 1, index: 0n, identifier: 205n, criteriaProof: [] }]);
    expect(alone.fulfillments.map(f => [Number(f.offerComponents[0]!.orderIndex), Number(f.considerationComponents[0]!.orderIndex), Number(f.considerationComponents[0]!.itemIndex)]))
      .toEqual([[1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 2]]);
    expect(alone.recipient).toBe(SB_SELLER);
    expect(encodeSellBatch({ call: alone }).slice(0, 10)).toBe('0xf2d12b12');
  });

  it('re-indexes every pair onto offers first, then seller orders', () => {
    const { fills, seller, call } = assertSellBatch(sellBatchData(), sellBatchExpectation());
    expect(buildSellBatchCall(fills, seller)).toEqual(call);
    expect(call.orders).toEqual([...fills.map(fill => fill.order), ...fills.map(fill => fill.mirror)]);
    expect(call.fulfillments.slice(4, 7).map(f => [Number(f.offerComponents[0]!.orderIndex), Number(f.considerationComponents[0]!.orderIndex), Number(f.considerationComponents[0]!.itemIndex)]))
      .toEqual([[4, 1, 0], [1, 1, 1], [1, 4, 0]]);
  });
});

describe('confirmation helpers', () => {
  const guarded = () => assertSellBatch(sellBatchData(), sellBatchExpectation());

  it('sellBatchShown lists each token with its offer and payout', () => {
    expect(sellBatchShown(guarded())).toEqual([
      { tokenId: '201', bidId: sellBatchVectors.offers.item.bidId, sellerNetWei: 940000000000000000n },
      { tokenId: '200', bidId: `opensea-${sellBatchVectors.openSea.item.orderHash}`, sellerNetWei: 781110000000000000n },
      { tokenId: '205', bidId: sellBatchVectors.offers.collection.bidId, sellerNetWei: 846000000000000000n },
    ]);
  });

  it('isSellBatchUnchanged holds only for the same tokens, offers and payouts', () => {
    const shown = sellBatchShown(guarded());
    expect(isSellBatchUnchanged(guarded(), shown)).toBe(true);
    expect(isSellBatchUnchanged(guarded(), [...shown].reverse())).toBe(true);
    expect(isSellBatchUnchanged(guarded(), shown.map(entry => ({ ...entry, bidId: entry.bidId.toUpperCase().replace('OSWIKI-0X', 'oswiki-0x').replace('OPENSEA-0X', 'opensea-0x') })))).toBe(true);

    expect(isSellBatchUnchanged(guarded(), shown.map((entry, i) => (i === 0 ? { ...entry, sellerNetWei: entry.sellerNetWei + 1n } : entry)))).toBe(false);
    expect(isSellBatchUnchanged(guarded(), shown.map((entry, i) => (i === 2 ? { ...entry, bidId: `oswiki-0x${'ab'.repeat(32)}` } : entry)))).toBe(false);
    expect(isSellBatchUnchanged(guarded(), shown.slice(0, 2))).toBe(false);
    expect(isSellBatchUnchanged(guarded(), [...shown, { tokenId: '999', bidId: shown[0]!.bidId, sellerNetWei: 1n }])).toBe(false);
    expect(isSellBatchUnchanged(guarded(), [shown[0]!, shown[0]!, shown[2]!])).toBe(false);
    expect(isSellBatchUnchanged(guarded(), [shown[0]!, { ...shown[1]!, tokenId: '999' }, shown[2]!])).toBe(false);

    const data = sellBatchData();
    data.fills.splice(OPENSEA_ITEM, 1);
    expect(isSellBatchUnchanged(assertSellBatch(rebuildSellBatch(data), sellBatchExpectation()), shown)).toBe(false);
  });

  it('isSellBatchStale follows the OpenSea accept rule', () => {
    const fetchedAt = SB_NOW * 1000;
    const batch = guarded();
    expect(isSellBatchStale(fetchedAt, batch, fetchedAt + 30_000)).toBe(false);
    expect(isSellBatchStale(fetchedAt, batch, fetchedAt + 61_000)).toBe(true);
    expect(isSellBatchStale(fetchedAt, { expiresAt: SB_NOW + 50 }, fetchedAt)).toBe(true);
    expect(isSellBatchStale(fetchedAt, { expiresAt: SB_NOW + 61 }, fetchedAt)).toBe(false);
  });
});

describe('fixture isolation', () => {
  it('no case leaked a mutation into the pinned vectors', () => {
    expect(JSON.stringify(sellBatchVectors)).toBe(PRISTINE);
  });
});
