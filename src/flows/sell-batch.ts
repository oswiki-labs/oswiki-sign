import type { Address } from 'viem';

import { cleanTokenId, cleanWord, sanitizeServerText } from '../api.js';
import { sendGuardedTx } from '../chain.js';
import { SEAPORT_ADDRESS, type SupportedChainId } from '../constants.js';
import { wrapped } from '../format.js';
import { Card, percentLabel, shortHex, type CardPreview } from '../format-card.js';
import { offersFulfilled, revertMessage } from '../seaport/fulfill.js';
import { readConduitApproval, readSeaportCounter, royaltySourceLabel, UNVERIFIED_ROYALTY_LABEL, type VerifiedRoyalty } from '../seaport/listing.js';
import {
  assertSellBatch,
  encodeSellBatch,
  isSellBatchStale,
  isSellBatchUnchanged,
  SELL_BATCH_MAX_FILLS,
  sellBatchCounterMakers,
  SellBatchGuardError,
  type GuardedSellBatch,
  type GuardedSellFill,
  type SellBatchBook,
  type SellBatchData,
} from '../seaport/sell-batch.js';
import { isSignedZone } from '../seaport/zone.js';
import { checkAcceptRoyalty, royaltyLeg } from './accept.js';
import { assertVerifiedOrTrusted } from './collection-check.js';
import { ADDRESS_RE, assertCollectionAllowed, assertHolds, chainOf, GuardError, me, probeConduit, readIsErc1155, setApprovalData, TOKEN_ID_RE, type Ctx } from './common.js';
import { assertSafeForWeth } from './payment-processor.js';
import { applyMinFloor, belowFloor, belowFloorLabel, fetchFloor } from './references.js';
import { afterSends, txStep } from './tx-steps.js';

export const MAX_SELL_BATCH = SELL_BATCH_MAX_FILLS;

export interface SellBatchPlanFill {
  tokenId: string;
  bidId: string;
  book: SellBatchBook;
  maker: Address;
  offerWei: bigint;
  sellerNetWei: bigint;
  /** OSWiki fills: the verified royalty recipient of the bid, null without a royalty leg. */
  royaltyRecipient: Address | null;
}

export interface SellBatchPlan {
  kind: 'sellBatch';
  chainId: SupportedChainId;
  wallet: Address;
  contract: Address;
  fills: SellBatchPlanFill[];
  offerWei: bigint;
  sellerNetWei: bigint;
  belowFloorWei: bigint;
}

const BOOK_NAME: Record<SellBatchBook, string> = { oswiki: 'OSWiki', opensea: 'OpenSea' };
const KIND_LABEL: Record<GuardedSellFill['kind'], string> = { item: 'offer on this token', collection: 'collection offer', criteria: 'trait offer' };
const SKIP_REASON: Record<string, string> = {
  not_owner: 'not held by this wallet',
  offer_unavailable: 'its offer is no longer available',
  opensea_unavailable: 'OpenSea offers cannot be checked right now',
};

interface Quote {
  guarded: GuardedSellBatch;
  data: SellBatchData;
  fetchedAt: number;
}

/** The API's quote, the live counter of every OSWiki bidder, then the guard; only what the guard returns is used. */
async function loadQuote(ctx: Ctx, chainId: SupportedChainId, contract: Address, tokenIds: string[], pins?: Array<{ tokenId: string; bidId: string }>): Promise<Quote> {
  const fetchedAt = ctx.now();
  const data = await ctx.api.sellBatchData({ chainId, fulfiller: me(ctx), contract, tokenIds, ...(pins ? { pins } : {}) });
  if (Array.isArray(data.fills) && data.fills.length > SELL_BATCH_MAX_FILLS) throw new SellBatchGuardError('fill count');
  const client = ctx.chains.client(chainId);
  const counters = Object.fromEntries(await Promise.all(sellBatchCounterMakers(data).map(async maker => [maker, await readSeaportCounter(client, maker)] as const)));
  const guarded = assertSellBatch(data, { chainId, seller: me(ctx), contract, tokenIds, counters, nowSeconds: Math.floor(ctx.now() / 1000) });
  return { guarded, data, fetchedAt };
}

interface Leftover {
  tokenId: string;
  reason: string;
  apiMessage: string;
}

/** Requested tokens the quote does not sell. The card words the reason itself; the API's text only reaches the note for the AI. */
function leftovers(data: SellBatchData, tokenIds: string[], guarded: GuardedSellBatch): Leftover[] {
  const filled = new Set(guarded.fills.map(fill => fill.tokenId.toString()));
  const reasons = new Map<string, { reason: string; apiMessage: string }>();
  for (const entry of Array.isArray(data.skipped) ? data.skipped as unknown[] : []) {
    const row = (entry ?? {}) as Record<string, unknown>;
    const tokenId = cleanTokenId(row.tokenId);
    if (tokenId === null || reasons.has(tokenId)) continue;
    const code = cleanWord(row.code);
    reasons.set(tokenId, { reason: SKIP_REASON[code] ?? `no usable offer${code ? ` (${code})` : ''}`, apiMessage: sanitizeServerText(row.message, 160) });
  }
  for (const entry of Array.isArray(data.unmatched) ? data.unmatched as unknown[] : []) {
    const tokenId = cleanTokenId(entry);
    if (tokenId !== null && !reasons.has(tokenId)) reasons.set(tokenId, { reason: 'no offer', apiMessage: '' });
  }
  return tokenIds.filter(tokenId => !filled.has(tokenId)).map(tokenId => ({ tokenId, ...(reasons.get(tokenId) ?? { reason: 'not placed, no reason given', apiMessage: '' }) }));
}

function plural(count: number): string {
  return `${count} NFT${count === 1 ? '' : 's'}`;
}

/** Only fills authorized by Yuga's signed zone get past a validator that blocks the bare conduit. */
function allSignedZone(guarded: Pick<GuardedSellBatch, 'fills'>): boolean {
  return guarded.fills.every(fill => fill.book === 'oswiki' && isSignedZone(fill.order.parameters.zone));
}

async function simulate(ctx: Ctx, chainId: SupportedChainId, guarded: GuardedSellBatch): Promise<void> {
  try {
    await ctx.chains.client(chainId).call({ account: ctx.account.address, to: SEAPORT_ADDRESS, data: encodeSellBatch(guarded), value: 0n });
  } catch (err) {
    throw new GuardError(`Selling would fail: ${revertMessage(err)}. Nothing was sent.`);
  }
}

export async function previewSellBatch(ctx: Ctx, input: { chainId: number; contract: string; tokenIds: string[]; allowNoFloor?: boolean }): Promise<CardPreview<SellBatchPlan>> {
  const chainId = chainOf(input.chainId);
  if (typeof input.contract !== 'string' || !ADDRESS_RE.test(input.contract)) throw new GuardError('contract must be a 0x address.');
  const contract = input.contract.toLowerCase() as Address;
  const tokenIds = Array.isArray(input.tokenIds) ? input.tokenIds : [];
  if (tokenIds.some(tokenId => typeof tokenId !== 'string' || !TOKEN_ID_RE.test(tokenId))) throw new GuardError('tokenIds must be decimal token ids.');
  if (tokenIds.length < 1 || tokenIds.length > MAX_SELL_BATCH) throw new GuardError(`Sell 1 to ${MAX_SELL_BATCH} NFTs into offers at once. Nothing was sent.`);
  if (new Set(tokenIds).size !== tokenIds.length) throw new GuardError('The same token is named twice. Nothing was sent.');
  assertCollectionAllowed(ctx.config, contract);

  const wallet = me(ctx);
  const client = ctx.chains.client(chainId);
  if (await readIsErc1155(client, contract)) throw new GuardError('This collection is ERC-1155: only ERC-721 NFTs can be sold into offers in one transaction. Use preview_accept_offer for one OSWiki offer. Nothing was sent.');
  await Promise.all(tokenIds.map(tokenId => assertHolds(client, wallet, { contract, tokenId, isErc1155: false, quantity: 1n })));

  const { guarded, data } = await loadQuote(ctx, chainId, contract, tokenIds);
  const fills = guarded.fills;
  const [approved, probe, { info, floor }] = await Promise.all([
    readConduitApproval(client, contract, wallet),
    probeConduit(client, wallet, { contract, tokenId: fills[0]!.tokenId.toString(), isErc1155: false, quantity: 1n }),
    fetchFloor(ctx, chainId, contract),
    assertSafeForWeth(client, chainId, wallet, 'sale'),
  ]);
  assertVerifiedOrTrusted(ctx.config, chainId, { address: contract, name: info?.name, verified: info?.verified, verifiedBeforeOutage: ctx.api.verifiedBeforeOutage(chainId, contract) });
  if (probe === 'blocked' && !allSignedZone(guarded)) throw new GuardError('This collection blocks transfers through the OpenSea conduit, so its NFTs cannot be sold into offers here.');

  const floorNotes = new Set<string>();
  let belowFloorWei = 0n;
  for (const fill of fills) {
    const note = applyMinFloor(floor, fill.amounts.sellerNetWei, ctx.config.minListFloorPct, chainId, `Your payout for #${fill.tokenId}`, input.allowNoFloor === true);
    if (note) floorNotes.add(note);
    belowFloorWei += belowFloor(floor.wei, fill.amounts.offerWei);
  }
  const royalties = await Promise.all(fills.map(fill => (fill.book === 'oswiki'
    ? checkAcceptRoyalty(ctx, chainId, { contract, consideration: fill.order.parameters.consideration, offerWei: fill.amounts.offerWei }, fill.tokenId.toString())
    : Promise.resolve<VerifiedRoyalty | null>(null))));

  if (approved) await simulate(ctx, chainId, guarded);

  const plan: SellBatchPlan = {
    kind: 'sellBatch',
    chainId,
    wallet,
    contract,
    fills: fills.map((fill, i) => ({
      tokenId: fill.tokenId.toString(),
      bidId: fill.bidId,
      book: fill.book,
      maker: fill.maker,
      offerWei: fill.amounts.offerWei,
      sellerNetWei: fill.amounts.sellerNetWei,
      royaltyRecipient: royalties[i]?.recipient ?? null,
    })),
    offerWei: guarded.amounts.offerWei,
    sellerNetWei: guarded.amounts.sellerNetWei,
    belowFloorWei,
  };

  const name = info?.name || shortHex(contract);
  const count = fills.length;
  const notSold = leftovers(data, tokenIds, guarded);
  const card = new Card(count === 1 ? 'sale' : `sale of ${count} NFTs`, chainId, { irreversible: true })
    .text(`Sell ${count} ${name} ${count === 1 ? 'NFT' : 'NFTs'}`)
    .text(count === 1 ? 'Into an offer, in one transaction.' : `Into offers, in one transaction: all ${count} sell together, or none of them.`, 2)
    .rule();
  for (const fill of fills) {
    card.text(`#${fill.tokenId} → ${BOOK_NAME[fill.book]} · ${KIND_LABEL[fill.kind]}`, 0, 2)
      .row(`${shortHex(fill.maker)} offers`, wrapped(fill.amounts.offerWei, chainId), 2)
      .row(`You receive for #${fill.tokenId}`, wrapped(fill.amounts.sellerNetWei, chainId), 2);
  }

  const { offerWei, oswikiFeeWei, royaltyWei, otherFeesWei, sellerNetWei } = guarded.amounts;
  const oswikiFills = fills.filter(fill => fill.book === 'oswiki');
  const oswikiOfferWei = oswikiFills.reduce((sum, fill) => sum + fill.amounts.offerWei, 0n);
  const paidRoyalties = royalties.filter((royalty): royalty is VerifiedRoyalty => royalty !== null && royalty.recipient !== null);
  const royaltyRecipients = [...new Set(paidRoyalties.map(royalty => royalty.recipient!))];
  card.rule().row(count === 1 ? 'Offer' : 'Offers total', wrapped(offerWei, chainId));
  if (oswikiFills.length > 0) {
    card.row(`OSWiki fee ${percentLabel(oswikiFeeWei, oswikiOfferWei)}`, `−${wrapped(oswikiFeeWei, chainId)}`, 2);
    if (royaltyRecipients.length > 0) {
      const to = royaltyRecipients.length === 1 ? shortHex(royaltyRecipients[0]!) : `${royaltyRecipients.length} recipients`;
      card.row(`Royalty ${percentLabel(royaltyWei, oswikiOfferWei)} → ${to}`, `−${wrapped(royaltyWei, chainId)}`, 2);
      if (paidRoyalties.every(royalty => royalty.source === 'ERC-2981')) card.text('✓ matches on-chain ERC-2981 royaltyInfo', 4);
      else card.warn(`Royalty ${UNVERIFIED_ROYALTY_LABEL}.`, 2);
    } else {
      card.row('Royalty', 'none', 2);
    }
  }
  if (otherFeesWei > 0n) card.row('OpenSea fees and royalties', `−${wrapped(otherFeesWei, chainId)}`, 2);
  card.row('You receive', wrapped(sellerNetWei, chainId));
  if (floor.warning) card.warn(floor.warning, 2);
  for (const note of floorNotes) card.warn(note, 2);
  if (belowFloorWei > 0n) card.text(belowFloorLabel(floor.wei, belowFloorWei, chainId), 2);

  if (notSold.length > 0 || data.openSeaChecked === false) {
    card.rule();
    if (notSold.length > 0) card.text(`Not part of this sale (${plural(notSold.length)}):`);
    for (const entry of notSold) card.text(`#${entry.tokenId}: ${entry.reason}`, 2, 2);
    if (data.openSeaChecked === false) card.warn('OpenSea offers could not be checked right now: only OSWiki offers were compared.');
  }
  card.rule()
    .text(approved ? 'No approval needed.' : `First a one-time approval: let the OpenSea conduit move your ${name} (1 transaction, you pay gas).`)
    .text(approved ? '✓ Simulated just now: it goes through.' : 'The sale is simulated right before sending, after the approval.')
    .details([`Seaport ${shortHex(SEAPORT_ADDRESS)}`, `collection ${shortHex(contract)}`]);

  const note = [
    `Selling ${plural(count)} of ${contract} into offers: one matchAdvancedOrders transaction to Seaport ${SEAPORT_ADDRESS} that sells all of them or none.`,
    ...fills.map((fill, i) => {
      const royalty = royalties[i];
      const royaltyText = royalty?.recipient ? `, royalty ${wrapped(royalty.wei, chainId)} to ${royalty.recipient} (${royaltySourceLabel(royalty.source)})` : '';
      return `- #${fill.tokenId}: ${BOOK_NAME[fill.book]} ${KIND_LABEL[fill.kind]} ${fill.bidId} from ${fill.maker}, offer ${wrapped(fill.amounts.offerWei, chainId)}, you receive ${wrapped(fill.amounts.sellerNetWei, chainId)}${royaltyText}`;
    }),
    ...(notSold.length > 0 ? [`Not part of this sale, tell the user: ${notSold.map(entry => `#${entry.tokenId} (${entry.reason}${entry.apiMessage ? `; the API said: ${entry.apiMessage}` : ''})`).join(', ')}.`] : []),
  ];
  return { text: card.render(), plan, note };
}

const CHANGED = 'The offers changed since the preview. Run the preview again.';

/** A quote pinned to the plan's offers that still sells exactly the planned tokens to the planned makers for the planned amounts. */
async function confirmQuote(ctx: Ctx, plan: SellBatchPlan): Promise<Quote> {
  const { chainId, contract } = plan;
  const tokenIds = plan.fills.map(fill => fill.tokenId);
  const quote = await loadQuote(ctx, chainId, contract, tokenIds, plan.fills.map(fill => ({ tokenId: fill.tokenId, bidId: fill.bidId })));
  if (leftovers(quote.data, tokenIds, quote.guarded).length > 0) throw new GuardError(CHANGED);
  if (!isSellBatchUnchanged(quote.guarded, plan.fills)) throw new GuardError(CHANGED);
  const planned = new Map(plan.fills.map(fill => [fill.tokenId, fill]));
  for (const fill of quote.guarded.fills) {
    const before = planned.get(fill.tokenId.toString());
    if (!before || fill.maker !== before.maker || fill.book !== before.book || fill.amounts.offerWei !== before.offerWei) throw new GuardError(CHANGED);
    if (fill.book === 'oswiki' && royaltyLeg(fill.order.parameters.consideration, chainId).recipient !== before.royaltyRecipient) throw new GuardError(CHANGED);
  }
  return quote;
}

export async function executeSellBatch(ctx: Ctx, plan: SellBatchPlan, commit: () => void): Promise<string> {
  const { chainId, contract } = plan;
  const wallet = me(ctx);
  if (plan.wallet !== wallet) throw new GuardError('This plan was made for another wallet.');
  assertCollectionAllowed(ctx.config, contract);
  let quote = await confirmQuote(ctx, plan);
  const refreshed = async (): Promise<Quote> => (isSellBatchStale(quote.fetchedAt, quote.guarded, ctx.now()) ? confirmQuote(ctx, plan) : quote);

  const client = ctx.chains.client(chainId);
  await Promise.all(plan.fills.map(fill => assertHolds(client, wallet, { contract, tokenId: fill.tokenId, isErc1155: false, quantity: 1n })));
  await assertSafeForWeth(client, chainId, wallet, 'sale');
  const approved = await readConduitApproval(client, contract, wallet);
  const nftContracts = new Set([contract]);
  const count = plan.fills.length;
  const log: string[] = [];

  if (approved) {
    quote = await refreshed();
    await simulate(ctx, chainId, quote.guarded);
  }
  commit();
  try {
    if (!approved) {
      const approval = await txStep(log, `Approve the OpenSea conduit on ${contract}`, () => sendGuardedTx(ctx.chains, ctx.account, { chainId, to: contract, data: setApprovalData(), value: 0n }, nftContracts));
      log.push(`Approved the OpenSea conduit on ${contract} (tx ${approval.hash}).`);
      if (!allSignedZone(quote.guarded) && await probeConduit(client, wallet, { contract, tokenId: plan.fills[0]!.tokenId, isErc1155: false, quantity: 1n }) === 'blocked') {
        throw new GuardError('This collection blocks transfers through the OpenSea conduit; the NFTs were not sold.');
      }
      quote = await refreshed();
      await simulate(ctx, chainId, quote.guarded);
    }
    const { guarded } = quote;
    const sent = await txStep(log, `Sell ${plural(count)} into offers`, () => sendGuardedTx(ctx.chains, ctx.account, { chainId, to: SEAPORT_ADDRESS, data: encodeSellBatch(guarded), value: 0n }, nftContracts));
    const filled = offersFulfilled(sent.logs, guarded.fills.map(fill => ({ orderHash: fill.orderHash, token: contract, identifier: fill.tokenId })));
    const sold = guarded.fills.filter((_, i) => filled[i]);
    log.push(`Transaction ${sent.hash} confirmed: ${sold.length} of ${plural(count)} sold for ${wrapped(sold.reduce((sum, fill) => sum + fill.amounts.sellerNetWei, 0n), chainId)} net.`);
    guarded.fills.forEach((fill, i) => {
      log.push(filled[i]
        ? `- Sold ${contract} #${fill.tokenId} for ${wrapped(fill.amounts.sellerNetWei, chainId)} net (${BOOK_NAME[fill.book]} offer ${fill.bidId}).`
        : `- #${fill.tokenId} did not fill: the transaction shows no fill of ${fill.bidId} for it.`);
    });
  } catch (err) {
    throw afterSends(log, err);
  }
  return log.join('\n');
}
