import { decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { SEAPORT_CANCEL_ABI } from '../src/abi.js';
import { OPENSEA_CONDUIT_KEY, OPENSEA_FEE_RECIPIENT, SEAPORT_ADDRESS, WRAPPED_NATIVE, ZERO_ADDRESS } from '../src/constants.js';
import { OPENSEA_SIGNED_ZONE } from '../src/seaport/opensea.js';
import { buildListingOrder, buildOfferOrder, serializeOrderComponents, type OrderComponents } from '../src/seaport/order.js';
import { hashOrderComponents } from '../src/seaport/sign.js';
import { cancelLogs, COLLECTION, confirmIdOf, ETH, flat, harness, MAINNET_FEE_RECIPIENT, OTHER_SELLER, TEST_ADDRESS, type Harness } from './helpers.js';

const NOW_SECONDS = Date.parse('2026-10-10T12:00:00Z') / 1000;
const AMOUNT = 4n * ETH / 10n;
const GONE = 'these orders can never be filled again';
const UNREAD = '⚠ The OpenSea copy of your offer on Otherdeed Expanded #3 stays live: its order data could not be verified, so it can still be filled on OpenSea until it expires. Cancel it on OpenSea.';

const offer = buildOfferOrder({ offerer: TEST_ADDRESS, kind: 'item', token: COLLECTION, tokenId: '3', isErc1155: false, currency: WRAPPED_NATIVE[1]!, amountWei: AMOUNT, feeWei: AMOUNT / 100n, feeRecipient: MAINNET_FEE_RECIPIENT, counter: 0n, durationSeconds: 86400, nowSeconds: NOW_SECONDS });
const offerCopy: OrderComponents = {
  ...offer,
  zone: OPENSEA_SIGNED_ZONE,
  orderType: 2,
  conduitKey: OPENSEA_CONDUIT_KEY,
  salt: 77n,
  consideration: [offer.consideration[0]!, { ...offer.consideration[1]!, recipient: OPENSEA_FEE_RECIPIENT }],
};
const listing = buildListingOrder({ offerer: TEST_ADDRESS, token: COLLECTION, tokenId: '7', isErc1155: false, unitPriceWei: ETH, feeBps: 100, feeRecipient: MAINNET_FEE_RECIPIENT, counter: 0n, durationSeconds: 86400, nowSeconds: NOW_SECONDS });

const bidId = `oswiki-${hashOrderComponents(offer)}`;
const askId = `oswiki-${hashOrderComponents(listing)}`;
/** Another live offer of the same wallet, which the API must not be able to pass off as the copy. */
const otherOffer: OrderComponents = { ...offerCopy, consideration: [{ ...offerCopy.consideration[0]!, identifierOrCriteria: 4n }, offerCopy.consideration[1]!] };
const endedCopy: OrderComponents = { ...offerCopy, endTime: BigInt(NOW_SECONDS - 60) };
const copyHash = hashOrderComponents(offerCopy);
const copy = (overrides: Record<string, unknown> = {}) => ({ orderHash: copyHash, status: 'posted', parameters: serializeOrderComponents(offerCopy), ...overrides });

function setup(h: Harness, opensea: unknown, listingCopy: unknown = null): void {
  h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, name: 'Otherdeed Expanded' }));
  h.api.routes.set(`GET /v1/orders/bids/${bidId}/components`, () => ({ parameters: serializeOrderComponents(offer), opensea }));
  h.api.routes.set(`GET /v1/orders/asks/${askId}/components`, () => ({ parameters: serializeOrderComponents(listing), opensea: listingCopy }));
  h.api.routes.set('GET /v1/bids', () => [{ bidId, kind: 'item', tokenId: '3', contract: { address: COLLECTION }, maker: TEST_ADDRESS, price: 0.4, priceWei: AMOUNT.toString() }]);
  h.api.routes.set('GET /v1/listings', () => []);
}

function cancelledOnChain(h: Harness): Hex[] {
  return h.chain.sent.flatMap((tx) => {
    expect(tx.to).toBe(SEAPORT_ADDRESS);
    const { args } = decodeFunctionData({ abi: SEAPORT_CANCEL_ABI, data: tx.data.slice(0, -8) as Hex });
    return (args[0] as unknown as OrderComponents[]).map(order => hashOrderComponents(order));
  });
}

describe('cancelling an offer with an OpenSea copy', () => {
  it.each([
    ['by bidId', { bidIds: [bidId] }],
    ['with all: true', { all: true }],
  ])('cancels both %s and shows the copy on the card', async (_name, args) => {
    const h = harness({ logsFor: () => cancelLogs([hashOrderComponents(offer), copyHash], TEST_ADDRESS) });
    setup(h, copy());
    const preview = await h.call('preview_cancel', { chainId: 1, ...args });
    expect(preview.isError, preview.text).toBe(false);
    expect(preview.text).toMatch(/\n {2}and its linked OpenSea offer +0\.4 WETH\n/);
    expect(preview.text).toContain(`Also cancels 1 linked OpenSea order(s): opensea-${copyHash}.`);
    expect(flat(preview.text)).toContain(GONE);

    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(cancelledOnChain(h)).toEqual([hashOrderComponents(offer), copyHash]);
    expect(result.text).toContain(`- ${bidId}: cancelled`);
    expect(result.text).toContain(`- opensea-${copyHash}: cancelled`);
    expect(h.ctx.state.cancelsToday()).toBe(1);
  });

  it('cancels a copy in a state it does not know', async () => {
    const h = harness();
    for (const status of ['retrying', null, undefined]) {
      setup(h, copy({ status }));
      const preview = await h.call('preview_cancel', { chainId: 1, bidIds: [bidId] });
      expect(preview.text).toContain(`Also cancels 1 linked OpenSea order(s): opensea-${copyHash}.`);
    }
  });

  it('cancels a copy whose post failed too: OpenSea may have taken it all the same', async () => {
    const h = harness({ logsFor: () => cancelLogs([hashOrderComponents(offer), copyHash], TEST_ADDRESS) });
    setup(h, copy({ status: 'failed' }));
    const preview = await h.call('preview_cancel', { chainId: 1, bidIds: [bidId] });
    expect(preview.text).toContain(`Also cancels 1 linked OpenSea order(s): opensea-${copyHash}.`);
    await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(cancelledOnChain(h)).toEqual([hashOrderComponents(offer), copyHash]);
  });

  it('reports a copy the transaction did not cancel', async () => {
    const h = harness({ logsFor: () => cancelLogs([hashOrderComponents(offer)], TEST_ADDRESS) });
    setup(h, copy({ status: 'queued' }));
    const preview = await h.call('preview_cancel', { chainId: 1, bidIds: [bidId] });
    const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
    expect(result.text).toContain(`- opensea-${copyHash}: NOT cancelled`);
  });

  it.each([
    ['another hash', copy({ orderHash: `0x${'11'.repeat(32)}` })],
    ['no order data', copy({ parameters: null })],
    ['unreadable order data', copy({ parameters: { ...serializeOrderComponents(offerCopy), salt: 'x' } })],
    ['another wallet', copy({ parameters: { ...serializeOrderComponents(offerCopy), offerer: OTHER_SELLER } })],
    ['an order for another token', { orderHash: hashOrderComponents(otherOffer), status: 'posted', parameters: serializeOrderComponents(otherOffer) }],
  ])('warns about a live copy it cannot rebuild (%s) and still cancels the offer', async (_name, opensea) => {
    const h = harness({ logsFor: () => cancelLogs([hashOrderComponents(offer)], TEST_ADDRESS) });
    setup(h, opensea);
    for (const args of [{ all: true }, { bidIds: [bidId] }]) {
      const preview = await h.call('preview_cancel', { chainId: 1, ...args });
      expect(preview.isError, preview.text).toBe(false);
      expect(flat(preview.text)).toContain('Cancelled on-chain for good, but NOT this OpenSea copy:');
      expect(flat(preview.text)).toContain(UNREAD);
      expect(flat(preview.text)).not.toContain(GONE);
      expect(preview.text).toContain(`NOT cancelled: the live OpenSea copy of ${bidId}.`);
      expect(preview.text).not.toContain('linked OpenSea offer');
      if (args.all) continue;
      const result = await h.call('execute', { confirmId: confirmIdOf(preview.text) });
      expect(cancelledOnChain(h)).toEqual([hashOrderComponents(offer)]);
      expect(result.text).toContain(`- OpenSea copy of ${bidId}: NOT cancelled`);
    }
  });

  it.each([
    ['none', null],
    ['failed and ended', { orderHash: hashOrderComponents(endedCopy), status: 'failed', parameters: serializeOrderComponents(endedCopy) }],
    ['failed without an order', copy({ status: 'failed', parameters: null })],
  ])('needs no warning without a live copy (%s)', async (_name, opensea) => {
    const h = harness();
    setup(h, opensea);
    const preview = await h.call('preview_cancel', { chainId: 1, bidIds: [bidId] });
    expect(flat(preview.text)).toContain(GONE);
    expect(preview.text).not.toContain('OpenSea copy');
    expect(preview.text).not.toContain('linked OpenSea');
  });
});

describe('cancelling a listing with an OpenSea copy', () => {
  const twin: OrderComponents = { ...listing, zone: ZERO_ADDRESS, orderType: 1, salt: 78n };

  it('names it a listing, and warns the same way when it cannot be rebuilt', async () => {
    const h = harness();
    setup(h, null, { orderHash: hashOrderComponents(twin), status: 'posted', parameters: serializeOrderComponents(twin) });
    const both = await h.call('preview_cancel', { chainId: 1, askIds: [askId] });
    expect(both.text).toMatch(/\n {2}and its linked OpenSea listing +1 ETH\n/);
    expect(flat(both.text)).toContain(GONE);

    setup(h, null, { orderHash: hashOrderComponents(twin), status: 'posted', parameters: null });
    const unread = await h.call('preview_cancel', { chainId: 1, askIds: [askId] });
    expect(flat(unread.text)).toContain('The OpenSea copy of your listing of Otherdeed Expanded #7 stays live');
    expect(flat(unread.text)).not.toContain(GONE);
  });
});
