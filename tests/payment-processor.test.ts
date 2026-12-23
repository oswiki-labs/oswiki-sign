import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, RpcRequestError, type Address, type Hex, type PublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import { describe, expect, it, vi } from 'vitest';

import { NFT_ABI, WRAPPED_NATIVE_ABI } from '../src/abi.js';
import { APECHAIN_ID, MAINNET_ID, OPENSEA_CONDUIT_ADDRESS, OPENSEA_CONDUIT_KEY, PAYMENT_PROCESSOR_V2, SEAPORT_ADDRESS, WRAPPED_NATIVE, ZERO_BYTES32 } from '../src/constants.js';
import { assertSafeForWeth, assertSafeReceiver } from '../src/flows/payment-processor.js';
import vectors from './fixtures/seaport-vectors.json' with { type: 'json' };
import { COLLECTION, confirmIdOf, ETH, fulfilledLog, harness, MAINNET_FEE_RECIPIENT, OTHER_SELLER, ROYALTY_RECIPIENT, TEST_ADDRESS, type Harness } from './helpers.js';
import { SB_CONTRACT, SB_NOW_MS, SB_TOKENS, sellBatchFillLogs, setupSellBatch } from './sell-batch-helpers.js';

const SECOND = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d' as Address;
const bool = (value: boolean) => encodeAbiParameters([{ type: 'bool' }], [value]);
const uint = (value: bigint) => encodeAbiParameters([{ type: 'uint256' }], [value]);
const rpcError = (code: number, message: string) => new RpcRequestError({ body: {}, url: 'https://rpc.test', error: { code, message, data: '0x' } as { code: number; message: string } });

/** A real viem client whose node answers each eth_call through `answer`. */
function node(answer: (call: { to: Address; data: Hex }) => Hex) {
  const calls: Array<{ to: Address; data: Hex }> = [];
  const request = vi.fn(async ({ params }: { method: string; params?: unknown }) => {
    const call = (params as [{ to: Address; data: Hex }])[0];
    calls.push({ to: call.to.toLowerCase() as Address, data: call.data });
    return answer(call);
  });
  return { calls, client: createPublicClient({ chain: mainnet, transport: custom({ request }, { retryCount: 0 }) }) as PublicClient };
}

describe('receiver check', () => {
  it('asks each collection once whether the receiver approves Payment Processor v2 and names the ones that do', async () => {
    const { calls, client } = node(call => bool(call.to.toLowerCase() === SECOND));
    await expect(assertSafeReceiver(client, MAINNET_ID, TEST_ADDRESS, [COLLECTION, SECOND, COLLECTION.toUpperCase().replace('0X', '0x')], 'buyer'))
      .rejects.toThrow(`Refused: this wallet still lets Payment Processor move its NFTs of ${SECOND}.`);
    expect(calls.map(call => call.to)).toEqual([COLLECTION, SECOND]);
    const { functionName, args } = decodeFunctionData({ abi: NFT_ABI, data: calls[0]!.data });
    expect([functionName, ...(args as readonly string[]).map(arg => arg.toLowerCase())]).toEqual(['isApprovedForAll', TEST_ADDRESS, PAYMENT_PROCESSOR_V2]);
  });

  it.each([
    ['says no', () => bool(false)],
    ['has no such function', () => { throw rpcError(3, 'execution reverted'); }],
    ['answers nothing', () => '0x' as Hex],
  ])('lets a receiver pass when the collection %s', async (_label, answer) => {
    await expect(assertSafeReceiver(node(answer).client, MAINNET_ID, TEST_ADDRESS, [COLLECTION], 'recipient')).resolves.toBeUndefined();
  });

  it.each([
    ['the node is unreachable', () => { throw new Error('rpc down'); }],
    ['the node reports an internal error, which viem calls a revert', () => { throw rpcError(-32603, 'internal error'); }],
    ['the node limits the rate', () => { throw rpcError(-32005, 'limit exceeded'); }],
  ])('refuses when %s', async (_label, answer) => {
    await expect(assertSafeReceiver(node(answer).client, MAINNET_ID, OTHER_SELLER, [COLLECTION], 'recipient'))
      .rejects.toThrow(`Could not check whether the receiving wallet ${OTHER_SELLER} still lets the exploited Payment Processor move its NFTs of ${COLLECTION}. Try again. Nothing was sent.`);
  });

  it('asks nothing on ApeChain', async () => {
    const { calls, client } = node(() => bool(true));
    await assertSafeReceiver(client, APECHAIN_ID, TEST_ADDRESS, [COLLECTION], 'buyer');
    await assertSafeForWeth(client, APECHAIN_ID, TEST_ADDRESS, 'wrap');
    expect(calls).toEqual([]);
  });
});

describe('check before WETH reaches a wallet', () => {
  it('reads what Payment Processor v2 may spend of its WETH', async () => {
    const { calls, client } = node(() => uint(0n));
    await expect(assertSafeForWeth(client, MAINNET_ID, TEST_ADDRESS, 'wrap')).resolves.toBeUndefined();
    expect(calls.map(call => call.to)).toEqual([WRAPPED_NATIVE[MAINNET_ID]]);
    const { functionName, args } = decodeFunctionData({ abi: WRAPPED_NATIVE_ABI, data: calls[0]!.data });
    expect([functionName, ...(args as readonly string[]).map(arg => arg.toLowerCase())]).toEqual(['allowance', TEST_ADDRESS, PAYMENT_PROCESSOR_V2]);
  });

  it.each([
    ['wrap', 'this wallet', 'no ETH was wrapped', 'Revoke that approval first (oswiki.xyz/revoke), then make the offer.'],
    ['sale', 'this wallet', 'nothing was sold', 'Revoke that approval first (oswiki.xyz/revoke), then accept the offer.'],
    ['send', `the receiving wallet ${TEST_ADDRESS}`, 'no WETH was sent', 'That approval must be revoked in the receiving wallet first (oswiki.xyz/revoke).'],
  ] as const)('refuses a %s from the first wei on, and when the amount cannot be read', async (step, whose, outcome, advice) => {
    const refused = assertSafeForWeth(node(() => uint(1n)).client, MAINNET_ID, TEST_ADDRESS, step);
    await expect(refused).rejects.toThrow(`Refused: ${whose} still lets Payment Processor spend its WETH.`);
    await expect(refused).rejects.toThrow(`so ${outcome}. ${advice}`);
    for (const answer of [() => { throw rpcError(3, 'execution reverted'); }, () => '0x' as Hex]) {
      await expect(assertSafeForWeth(node(answer).client, MAINNET_ID, TEST_ADDRESS, step)).rejects.toThrow(`Could not check whether ${whose} still lets the exploited Payment Processor spend its WETH, so ${outcome}.`);
    }
  });
});

const askId = `oswiki-${vectors.orders.erc721.orderHash}`;

function setupBuy(h: Harness) {
  h.api.routes.set(`POST /v1/listings/${askId}/buy-data`, () => ({
    askId, to: SEAPORT_ADDRESS, value: ETH.toString(),
    orderData: { parameters: vectors.orders.erc721.parameters, signature: vectors.orders.erc721.signature, numerator: 1, denominator: 1, extraData: '0x' },
  }));
  h.api.routes.set(`GET /v1/listings/${askId}`, () => ({ contract: { address: COLLECTION }, tokenId: '1', maker: OTHER_SELLER, status: 'active' }));
}

const approve = (h: Harness) => { h.chain.paymentProcessor.nfts = new Set([`${COLLECTION}:${TEST_ADDRESS}`]); };
const fail = (h: Harness) => { h.chain.paymentProcessor.nfts = new Error('rpc down'); };

describe('buying into a wallet that approves Payment Processor', () => {
  it.each([
    ['the approval is open', approve, /Refused: this wallet still lets Payment Processor move its NFTs of 0x790b/],
    ['the check fails', fail, /Could not check whether this wallet still lets/],
  ])('is refused at the preview and again right before sending when %s', async (_label, arrange, message) => {
    const h = harness({ logsFor: () => [fulfilledLog(vectors.orders.erc721.orderHash as Hex, OTHER_SELLER)] });
    setupBuy(h);
    const confirmId = confirmIdOf((await h.call('preview_buy', { chainId: 1, askIds: [askId] })).text);
    arrange(h);

    const preview = await h.call('preview_buy', { chainId: 1, askIds: [askId] });
    expect(preview).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    const executed = await h.call('execute', { confirmId });
    expect(executed).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(h.chain.sent).toEqual([]);
    expect(h.ctx.state.tradesToday()).toBe(0);
  });
});

function setupOffer(h: Harness) {
  h.api.routes.set('POST /v1/bids/requirements', (body) => {
    const item = (body as { items: Array<{ kind: string; contract: string; tokenId: string | null; amountWei: string; quantity: number }> }).items[0]!;
    const amount = BigInt(item.amountWei);
    const fee = amount / 100n;
    const royalty = amount / 20n;
    return {
      seaport: SEAPORT_ADDRESS, conduitKey: ZERO_BYTES32, sellerConduitKey: OPENSEA_CONDUIT_KEY,
      currency: { address: WRAPPED_NATIVE[1], symbol: 'WETH', decimals: 18 },
      feeRecipient: MAINNET_FEE_RECIPIENT, feeBps: 100, balanceWei: '0', allowanceWei: '0', openOffersWei: '0',
      requiredAllowanceWei: (amount * BigInt(item.quantity)).toString(),
      items: [{ contract: item.contract, tokenId: item.tokenId, kind: item.kind, isErc1155: false, blocked: false, reason: null, feeWei: fee.toString(), royaltyRecipient: ROYALTY_RECIPIENT, royaltyWei: royalty.toString(), sellerNetWei: (amount - fee - royalty).toString() }],
    };
  });
  h.api.routes.set('POST /v1/orders/bid', () => ({ bidId: 'oswiki-0x1' }));
}

describe('an offer that wraps ETH while Payment Processor may spend the WETH', () => {
  const offer = { chainId: 1, contract: COLLECTION, tokenId: '1', price: '0.4' };

  it.each([
    ['the allowance is open', 1n, /Refused: this wallet still lets Payment Processor spend its WETH/],
    ['the check fails', new Error('rpc down'), /Could not check whether this wallet still lets the exploited Payment Processor spend its WETH/],
  ])('is refused at the preview and again right before the wrap when %s', async (_label, weth, message) => {
    const h = harness();
    setupOffer(h);
    const confirmId = confirmIdOf((await h.call('preview_offer', offer)).text);
    h.chain.paymentProcessor.weth = weth;

    expect(await h.call('preview_offer', offer)).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(await h.call('execute', { confirmId })).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(h.chain.sent).toEqual([]);
    expect(h.ctx.state.tradesToday()).toBe(0);
  });

  it('goes through when the wallet has the WETH already and wraps nothing', async () => {
    const h = harness();
    setupOffer(h);
    h.chain.wrappedBalance = ETH;
    h.chain.paymentProcessor.weth = 1n;
    expect((await h.call('preview_offer', offer)).isError).toBe(false);
  });
});

describe('an offer whose NFT would arrive in a wallet that approves Payment Processor', () => {
  it.each([
    ['an item offer, the approval is open', '1', approve, /Refused: this wallet still lets Payment Processor move its NFTs of 0x790b.*then make the offer/],
    ['a collection offer, the approval is open', undefined, approve, /Refused: this wallet still lets Payment Processor move its NFTs of 0x790b/],
    ['the check fails', '1', fail, /Could not check whether this wallet still lets/],
  ])('is refused at the preview and before anything is sent: %s', async (_label, tokenId, arrange, message) => {
    const h = harness();
    setupOffer(h);
    h.chain.wrappedBalance = ETH;
    const offer = { chainId: 1, contract: COLLECTION, price: '0.4', ...(tokenId ? { tokenId } : {}) };
    const confirmId = confirmIdOf((await h.call('preview_offer', offer)).text);
    arrange(h);

    expect(await h.call('preview_offer', offer)).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(await h.call('execute', { confirmId })).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(h.chain.sent).toEqual([]);
    expect(h.api.requests.some(request => request.path === '/v1/orders/bid')).toBe(false);
    expect(h.ctx.state.tradesToday()).toBe(0);
  });
});

const bidVector = vectors.offers.offerErc721;
const bidId = `oswiki-${bidVector.orderHash}`;

function setupAccept(h: Harness) {
  h.chain.owners.set(`${COLLECTION}:1`, TEST_ADDRESS);
  h.api.routes.set(`GET /v1/bids/${bidId}`, () => ({ bidId, kind: 'single-token', tokenId: '1', contract: { address: COLLECTION }, maker: OTHER_SELLER }));
  h.api.routes.set(`GET /v1/collections/${COLLECTION}`, () => ({ address: COLLECTION, stats: { floorPrice: 1.2 } }));
  h.api.routes.set(`POST /v1/bids/${bidId}/accept-data`, () => ({
    bidId, kind: 'item', to: SEAPORT_ADDRESS, value: '0', method: 'fulfillBasicOrder_efficient_6GL6yc',
    amounts: { offerWei: '1000000000000000000', feeWei: '10000000000000000', royaltyWei: '50000000000000000', sellerNetWei: '940000000000000000' },
    approval: { token: COLLECTION, operator: OPENSEA_CONDUIT_ADDRESS },
    basicOrderParameters: bidVector.basicOrderParameters,
  }));
}

describe('a sale whose WETH Payment Processor could take', () => {
  const sales = [
    { name: 'one offer', tool: 'preview_accept_offer', args: { chainId: 1, bidId, tokenId: '1' }, make: () => { const h = harness({ logsFor: () => [fulfilledLog(bidVector.orderHash as Hex, OTHER_SELLER, { token: COLLECTION, identifier: 1n })] }); setupAccept(h); return h; } },
    { name: 'several offers at once', tool: 'preview_sell_into_offers', args: { chainId: 1, contract: SB_CONTRACT, tokenIds: SB_TOKENS }, make: () => { const h = harness({ now: SB_NOW_MS, logsFor: () => sellBatchFillLogs() }); setupSellBatch(h, { approved: false }); return h; } },
  ];

  it.each(sales.flatMap(sale => [
    { ...sale, when: 'the allowance is open', weth: 1n, message: /Refused: this wallet still lets Payment Processor spend its WETH.*nothing was sold/ },
    { ...sale, when: 'the check fails', weth: new Error('rpc down'), message: /Could not check whether this wallet still lets the exploited Payment Processor spend its WETH, so nothing was sold/ },
  ]))('$name: refused at the preview and before the approval when $when', async ({ tool, args, make, weth, message }) => {
    const h = make();
    const confirmId = confirmIdOf((await h.call(tool, args)).text);
    h.chain.paymentProcessor.weth = weth;

    expect(await h.call(tool, args)).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(await h.call('execute', { confirmId })).toMatchObject({ isError: true, text: expect.stringMatching(message) });
    expect(h.chain.sent).toEqual([]);
    expect(h.ctx.state.tradesToday()).toBe(0);
  });
});
