import type { Address } from 'viem';

import { sendGuardedTx } from '../chain.js';
import { getOswikiFeeRecipient, SEAPORT_ADDRESS, type SupportedChainId } from '../constants.js';
import { wrapped } from '../format.js';
import { Card, percentLabel, shortHex, type CardPreview } from '../format-card.js';
import { findOfferFulfilledEvent, orderHashFromAskId, revertMessage } from '../seaport/fulfill.js';
import { readConduitApproval, readOnchainRoyalty, readSeaportCounter, royaltySourceLabel, UNVERIFIED_ROYALTY_LABEL, verifyRoyalty, type VerifiedRoyalty } from '../seaport/listing.js';
import { assertOswikiSeaportOffer, encodeOfferAccept, type GuardedOfferAccept } from '../seaport/offer.js';
import { isOpenSeaAcceptStale } from '../seaport/opensea-offer.js';
import { SEAPORT_ITEM_TYPE, type OfferKind, type SeaportConsiderationItem } from '../seaport/order.js';
import { isSignedZone } from '../seaport/zone.js';
import { assertVerifiedOrTrusted } from './collection-check.js';
import { ADDRESS_RE, assertCollectionAllowed, assertHolds, chainOf, GuardError, me, ORDER_ID_RE, probeConduit, setApprovalData, TOKEN_ID_RE, type Ctx } from './common.js';
import { assertSafeForWeth } from './payment-processor.js';
import { applyMinFloor, belowFloor, belowFloorLabel, fetchFloor } from './references.js';
import { afterSends, txStep } from './tx-steps.js';

export interface AcceptPlan {
  kind: 'accept';
  chainId: SupportedChainId;
  wallet: Address;
  bidId: string;
  maker: Address;
  contract: Address;
  tokenId: string;
  offerKind: OfferKind;
  isErc1155: boolean;
  offerWei: bigint;
  sellerNetWei: bigint;
  royaltyRecipient: Address | null;
  belowFloorWei: bigint;
}

/** A guarded OSWiki bid as the royalty check reads it: the collection, the bid's consideration and the offer amount. */
export interface RoyaltySubject {
  contract: Address;
  consideration: SeaportConsiderationItem[];
  offerWei: bigint;
}

export function royaltyLeg(consideration: SeaportConsiderationItem[], chainId: SupportedChainId): { recipient: Address | null; wei: bigint } {
  const fee = getOswikiFeeRecipient(chainId).toLowerCase();
  const leg = consideration.slice(1).find(entry => entry.recipient !== fee);
  return leg ? { recipient: leg.recipient.toLowerCase() as Address, wei: leg.startAmount } : { recipient: null, wei: 0n };
}

/** The bidder's royalty leg comes out of the seller's payout: ERC-2981 when the collection has it, else labelled unverified and capped. */
export async function checkAcceptRoyalty(ctx: Ctx, chainId: SupportedChainId, bid: RoyaltySubject, tokenId: string): Promise<VerifiedRoyalty> {
  const leg = royaltyLeg(bid.consideration, chainId);
  if (leg.recipient === null || leg.wei === 0n) return { recipient: null, wei: 0n, source: 'none' };
  const onchain = await readOnchainRoyalty(ctx.chains.client(chainId), bid.contract, tokenId, bid.offerWei);
  return verifyRoyalty({ recipient: leg.recipient, wei: leg.wei, totalWei: bid.offerWei, quantity: 1n }, onchain, null, (reason) => {
    throw new GuardError(`The offer's royalty did not pass a safety check (${reason}). Nothing was sent.`);
  }, false);
}

interface LoadedAccept {
  guarded: GuardedOfferAccept;
  maker: Address;
  offerKind: OfferKind;
  fetchedAt: number;
}

async function loadAccept(ctx: Ctx, chainId: SupportedChainId, bidId: string, tokenId: string): Promise<LoadedAccept> {
  const fetchedAt = ctx.now();
  const meta = await ctx.api.bid(chainId, bidId);
  if (!ADDRESS_RE.test(meta.maker) || !ADDRESS_RE.test(meta.contract)) throw new GuardError(`Offer ${bidId} has no readable maker or collection.`);
  const offerKind: OfferKind | null = meta.kind === 'single-token' || meta.kind === 'item' ? 'item' : meta.kind === 'collection' ? 'collection' : null;
  if (!offerKind) throw new GuardError(`Offer ${bidId} is a "${meta.kind.slice(0, 30)}" offer, which this signer does not accept.`);
  if (offerKind === 'item' && meta.tokenId !== tokenId) throw new GuardError(`Offer ${bidId} is for token #${meta.tokenId}, not #${tokenId}.`);
  const maker = meta.maker.toLowerCase() as Address;
  const [data, counter] = await Promise.all([
    ctx.api.acceptData(chainId, bidId, me(ctx), tokenId),
    readSeaportCounter(ctx.chains.client(chainId), maker),
  ]);
  const guarded = assertOswikiSeaportOffer(data, { chainId, bidId, maker, fulfiller: me(ctx), contract: meta.contract, tokenId, kind: offerKind, counter, nowSeconds: Math.floor(ctx.now() / 1000) });
  return { guarded, maker, offerKind, fetchedAt };
}

const throughSignedZone = (guarded: GuardedOfferAccept) => isSignedZone(guarded.bidOrder.zone);

export async function previewAcceptOffer(ctx: Ctx, input: { chainId: number; bidId: string; tokenId: string; allowNoFloor?: boolean }): Promise<CardPreview<AcceptPlan>> {
  const chainId = chainOf(input.chainId);
  if (typeof input.bidId !== 'string' || !ORDER_ID_RE.test(input.bidId)) throw new GuardError('bidId must look like "oswiki-0x...".');
  if (typeof input.tokenId !== 'string' || !TOKEN_ID_RE.test(input.tokenId)) throw new GuardError('tokenId must be a decimal token id.');
  const { guarded, maker, offerKind } = await loadAccept(ctx, chainId, input.bidId, input.tokenId);
  assertCollectionAllowed(ctx.config, guarded.contract);
  if (maker === me(ctx)) throw new GuardError('This is your own offer.');

  const client = ctx.chains.client(chainId);
  const isErc1155 = guarded.bidOrder.consideration[0]!.itemType === SEAPORT_ITEM_TYPE.ERC1155;
  const item = { contract: guarded.contract, tokenId: input.tokenId, isErc1155, quantity: 1n };
  await assertHolds(client, me(ctx), item);
  const [approved, probe, { info, floor }] = await Promise.all([
    readConduitApproval(client, guarded.contract, me(ctx)),
    probeConduit(client, me(ctx), item),
    fetchFloor(ctx, chainId, guarded.contract),
    assertSafeForWeth(client, chainId, me(ctx), 'sale'),
  ]);
  assertVerifiedOrTrusted(ctx.config, chainId, { address: guarded.contract, name: info?.name, verified: info?.verified, verifiedBeforeOutage: ctx.api.verifiedBeforeOutage(chainId, guarded.contract) });
  if (probe === 'blocked' && !throughSignedZone(guarded)) throw new GuardError('This collection blocks transfers through the OpenSea conduit, so the offer cannot be accepted here.');
  const floorNote = applyMinFloor(floor, guarded.amounts.sellerNetWei, ctx.config.minListFloorPct, chainId, 'Your payout from this offer', input.allowNoFloor === true);
  const royalty = await checkAcceptRoyalty(ctx, chainId, { contract: guarded.contract, consideration: guarded.bidOrder.consideration, offerWei: guarded.amounts.offerWei }, input.tokenId);

  if (approved) {
    try {
      await client.call({ account: ctx.account.address, to: SEAPORT_ADDRESS, data: encodeOfferAccept(guarded), value: 0n });
    } catch (err) {
      throw new GuardError(`Accepting would fail: ${revertMessage(err)}. Nothing was sent.`);
    }
  }

  const plan: AcceptPlan = {
    kind: 'accept',
    chainId,
    wallet: me(ctx),
    bidId: input.bidId,
    maker,
    contract: guarded.contract,
    tokenId: input.tokenId,
    offerKind,
    isErc1155,
    offerWei: guarded.amounts.offerWei,
    sellerNetWei: guarded.amounts.sellerNetWei,
    royaltyRecipient: royalty.recipient,
    belowFloorWei: belowFloor(floor.wei, guarded.amounts.offerWei),
  };
  const name = info?.name || shortHex(guarded.contract);
  const { offerWei, feeWei, royaltyWei, sellerNetWei } = guarded.amounts;
  const card = new Card('sale', chainId, { irreversible: true })
    .text(`Sell ${name} #${input.tokenId}`)
    .text(`to ${shortHex(maker)} · ${offerKind === 'item' ? 'offer on this token' : 'collection offer'}`, 2)
    .row('Offer', wrapped(offerWei, chainId))
    .row(`OSWiki fee ${percentLabel(feeWei, offerWei)}`, `−${wrapped(feeWei, chainId)}`, 2);
  if (royalty.recipient) {
    card.row(`Royalty ${percentLabel(royalty.wei, offerWei)} → ${shortHex(royalty.recipient)}`, `−${wrapped(royaltyWei, chainId)}`, 2);
    if (royalty.source === 'ERC-2981') card.text('✓ matches on-chain ERC-2981 royaltyInfo', 4);
    else card.warn(`Royalty ${UNVERIFIED_ROYALTY_LABEL}.`, 2);
  } else {
    card.row('Royalty', 'none', 2);
  }
  card.row('You receive', wrapped(sellerNetWei, chainId));
  if (throughSignedZone(guarded)) card.text('Through Yuga\'s signed zone (this collection requires it)', 2);
  if (floor.warning) card.warn(floor.warning, 2);
  if (floorNote) card.warn(floorNote, 2);
  if (plan.belowFloorWei > 0n) card.text(belowFloorLabel(floor.wei, plan.belowFloorWei, chainId), 2);
  card.rule()
    .text(approved ? 'No approval needed.' : `First a one-time approval: let the OpenSea conduit move your ${name} (1 transaction, you pay gas).`)
    .text(approved ? '✓ Simulated just now: it goes through.' : 'The sale is simulated right before sending, after the approval.')
    .details([`Seaport ${shortHex(SEAPORT_ADDRESS)}`, `offer ${shortHex(input.bidId)}`, `collection ${shortHex(guarded.contract)}`]);
  const note = [
    `Accepting ${offerKind} offer ${input.bidId} from ${maker}: sell ${guarded.contract} #${input.tokenId}.`,
    royalty.recipient ? `Royalty ${wrapped(royalty.wei, chainId)} to ${royalty.recipient}, ${royaltySourceLabel(royalty.source)}.` : 'No royalty.',
    `One transaction to Seaport ${SEAPORT_ADDRESS}${throughSignedZone(guarded) ? `, through Yuga's signed zone ${guarded.bidOrder.zone} with a permission made out to this wallet` : ''}.`,
  ];
  return { text: card.render(), plan, note };
}

/** Fresh accept data that still sells the planned token to the planned maker for the planned amounts. */
async function confirmAccept(ctx: Ctx, plan: AcceptPlan): Promise<LoadedAccept> {
  const loaded = await loadAccept(ctx, plan.chainId, plan.bidId, plan.tokenId);
  const { guarded, maker } = loaded;
  if (maker !== plan.maker || guarded.contract !== plan.contract || guarded.amounts.sellerNetWei !== plan.sellerNetWei || guarded.amounts.offerWei !== plan.offerWei || royaltyLeg(guarded.bidOrder.consideration, plan.chainId).recipient !== plan.royaltyRecipient) {
    throw new GuardError('The offer changed since the preview. Run the preview again.');
  }
  return loaded;
}

export async function executeAcceptOffer(ctx: Ctx, plan: AcceptPlan, commit: () => void): Promise<string> {
  const { chainId } = plan;
  if (plan.wallet !== me(ctx)) throw new GuardError('This plan was made for another wallet.');
  let accept = await confirmAccept(ctx, plan);
  const { guarded } = accept;
  assertCollectionAllowed(ctx.config, guarded.contract);
  const client = ctx.chains.client(chainId);
  const item = { contract: guarded.contract, tokenId: plan.tokenId, isErc1155: plan.isErc1155, quantity: 1n };
  await assertHolds(client, me(ctx), item);
  await assertSafeForWeth(client, chainId, me(ctx), 'sale');
  const approved = await readConduitApproval(client, guarded.contract, me(ctx));
  const nftContracts = new Set([guarded.contract]);
  const log: string[] = [];

  commit();
  try {
    if (!approved) {
      const approval = await txStep(log, `Approve the OpenSea conduit on ${guarded.contract}`, () => sendGuardedTx(ctx.chains, ctx.account, { chainId, to: guarded.contract, data: setApprovalData(), value: 0n }, nftContracts));
      log.push(`Approved the OpenSea conduit on ${guarded.contract} (tx ${approval.hash}).`);
      if (!throughSignedZone(guarded) && await probeConduit(client, me(ctx), item) === 'blocked') throw new GuardError('This collection blocks transfers through the OpenSea conduit; the offer was not accepted.');
    }
    if (isOpenSeaAcceptStale(accept.fetchedAt, accept.guarded, ctx.now())) accept = await confirmAccept(ctx, plan);
    const data = encodeOfferAccept(accept.guarded);
    const sent = await txStep(log, 'Accept the offer', () => sendGuardedTx(ctx.chains, ctx.account, { chainId, to: SEAPORT_ADDRESS, data, value: 0n }, nftContracts));
    const filled = findOfferFulfilledEvent(sent.logs, orderHashFromAskId(plan.bidId)!, { token: guarded.contract, identifier: BigInt(plan.tokenId) });
    log.push(filled
      ? `Sold ${guarded.contract} #${plan.tokenId} for ${wrapped(plan.sellerNetWei, chainId)} net (tx ${sent.hash}).`
      : `Transaction ${sent.hash} confirmed but did not fill this offer.`);
  } catch (err) {
    throw afterSends(log, err);
  }
  return log.join('\n');
}
