import { BaseError, ContractFunctionZeroDataError, type Address, type PublicClient } from 'viem';

import { NFT_ABI, WRAPPED_NATIVE_ABI } from '../abi.js';
import { MAINNET_ID, PAYMENT_PROCESSOR_V2, WRAPPED_NATIVE, type SupportedChainId } from '../constants.js';
import { GuardError } from './common.js';

/** A contract without the function cannot have approved anyone. viem also files an RPC's own "internal error" under reverts, so only the EVM's words count. */
function hasNoApprovals(err: unknown): boolean {
  return err instanceof BaseError && err.walk(e => e instanceof ContractFunctionZeroDataError || /execution reverted/i.test(String((e as { details?: unknown }).details ?? ''))) !== null;
}

const REVOKE = 'Revoke that approval first (oswiki.xyz/revoke), then';
const REVOKE_THERE = 'That approval must be revoked in the receiving wallet first (oswiki.xyz/revoke)';
const RECEIVER_ADVICE = { buyer: `${REVOKE} buy`, bidder: `${REVOKE} make the offer`, recipient: REVOKE_THERE };

/** Payment Processor v2 still drains the Ethereum wallets that approved it: no NFT goes into one, not through an accepted offer either, and a check that fails refuses as well. */
export async function assertSafeReceiver(client: PublicClient, chainId: SupportedChainId, receiver: Address, contracts: string[], role: keyof typeof RECEIVER_ADVICE): Promise<void> {
  if (chainId !== MAINNET_ID) return;
  const unique = [...new Set(contracts.map(contract => contract.toLowerCase() as Address))];
  const approves = await Promise.all(unique.map(async (contract) => {
    try {
      return await client.readContract({ address: contract, abi: NFT_ABI, functionName: 'isApprovedForAll', args: [receiver, PAYMENT_PROCESSOR_V2] });
    } catch (err) {
      return hasNoApprovals(err) ? false : null;
    }
  }));
  const wallet = role === 'recipient' ? `the receiving wallet ${receiver}` : 'this wallet';
  const open = unique.filter((_, i) => approves[i] === true);
  if (open.length > 0) {
    throw new GuardError(`Refused: ${wallet} still lets Payment Processor move its NFTs of ${open.join(', ')}. Payment Processor was exploited and NFTs that arrive in such wallets are being stolen. ${RECEIVER_ADVICE[role]}. Nothing was sent.`);
  }
  const unread = unique.filter((_, i) => approves[i] === null);
  if (unread.length > 0) throw new GuardError(`Could not check whether ${wallet} still lets the exploited Payment Processor move its NFTs of ${unread.join(', ')}. Try again. Nothing was sent.`);
}

const WETH_STEPS = {
  wrap: { outcome: 'no ETH was wrapped', advice: `${REVOKE} make the offer` },
  sale: { outcome: 'nothing was sold', advice: `${REVOKE} accept the offer` },
  send: { outcome: 'no WETH was sent', advice: REVOKE_THERE },
};

/** The same for WETH about to reach a wallet, which that contract could take. */
export async function assertSafeForWeth(client: PublicClient, chainId: SupportedChainId, wallet: Address, step: keyof typeof WETH_STEPS): Promise<void> {
  if (chainId !== MAINNET_ID) return;
  const whose = step === 'send' ? `the receiving wallet ${wallet}` : 'this wallet';
  const { outcome, advice } = WETH_STEPS[step];
  let allowance: bigint;
  try {
    allowance = await client.readContract({ address: WRAPPED_NATIVE[chainId]!, abi: WRAPPED_NATIVE_ABI, functionName: 'allowance', args: [wallet, PAYMENT_PROCESSOR_V2] });
  } catch {
    throw new GuardError(`Could not check whether ${whose} still lets the exploited Payment Processor spend its WETH, so ${outcome}. Try again. Nothing was signed or sent.`);
  }
  if (allowance > 0n) throw new GuardError(`Refused: ${whose} still lets Payment Processor spend its WETH. Payment Processor was exploited and WETH in such wallets can be stolen, so ${outcome}. ${advice}. Nothing was signed or sent.`);
}
