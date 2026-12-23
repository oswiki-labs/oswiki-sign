import { BaseError, ContractFunctionZeroDataError, type Address, type PublicClient } from 'viem';

import { NFT_ABI, WRAPPED_NATIVE_ABI } from '../abi.js';
import { MAINNET_ID, PAYMENT_PROCESSOR_V2, WRAPPED_NATIVE, type SupportedChainId } from '../constants.js';
import { GuardError } from './common.js';

/** A contract without the function cannot have approved anyone. viem also files an RPC's own "internal error" under reverts, so only the EVM's words count. */
function hasNoApprovals(err: unknown): boolean {
  return err instanceof BaseError && err.walk(e => e instanceof ContractFunctionZeroDataError || /execution reverted/i.test(String((e as { details?: unknown }).details ?? ''))) !== null;
}

/** Payment Processor v2 still drains the Ethereum wallets that approved it: no NFT goes into one, and a check that fails refuses as well. */
export async function assertSafeReceiver(client: PublicClient, chainId: SupportedChainId, receiver: Address, contracts: string[], role: 'buyer' | 'recipient'): Promise<void> {
  if (chainId !== MAINNET_ID) return;
  const unique = [...new Set(contracts.map(contract => contract.toLowerCase() as Address))];
  const approves = await Promise.all(unique.map(async (contract) => {
    try {
      return await client.readContract({ address: contract, abi: NFT_ABI, functionName: 'isApprovedForAll', args: [receiver, PAYMENT_PROCESSOR_V2] });
    } catch (err) {
      return hasNoApprovals(err) ? false : null;
    }
  }));
  const wallet = role === 'buyer' ? 'this wallet' : `the receiving wallet ${receiver}`;
  const open = unique.filter((_, i) => approves[i] === true);
  if (open.length > 0) {
    throw new GuardError(`Refused: ${wallet} still lets Payment Processor move its NFTs of ${open.join(', ')}. Payment Processor was exploited and NFTs that arrive in such wallets are being stolen. ${role === 'buyer' ? 'Revoke that approval first (oswiki.xyz/revoke), then buy' : 'That approval must be revoked in the receiving wallet first (oswiki.xyz/revoke)'}. Nothing was sent.`);
  }
  const unread = unique.filter((_, i) => approves[i] === null);
  if (unread.length > 0) throw new GuardError(`Could not check whether ${wallet} still lets the exploited Payment Processor move its NFTs of ${unread.join(', ')}. Try again. Nothing was sent.`);
}

/** The same for ETH about to become WETH, which that contract could take. */
export async function assertSafeToWrap(client: PublicClient, chainId: SupportedChainId, wallet: Address): Promise<void> {
  if (chainId !== MAINNET_ID) return;
  let allowance: bigint;
  try {
    allowance = await client.readContract({ address: WRAPPED_NATIVE[chainId]!, abi: WRAPPED_NATIVE_ABI, functionName: 'allowance', args: [wallet, PAYMENT_PROCESSOR_V2] });
  } catch {
    throw new GuardError('Could not check whether this wallet still lets the exploited Payment Processor spend its WETH, so no ETH was wrapped. Try again. Nothing was signed or sent.');
  }
  if (allowance > 0n) throw new GuardError('Refused: this wallet still lets Payment Processor spend its WETH. Payment Processor was exploited and WETH in such wallets can be stolen, so no ETH was wrapped. Revoke that approval first (oswiki.xyz/revoke), then make the offer. Nothing was signed or sent.');
}
