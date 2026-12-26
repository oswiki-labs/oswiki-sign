import type { Address, Hex } from 'viem';

export const SEAPORT_ADDRESS = '0x0000000000000068f116a894984e2db1123eb395' as const;
export const OPENSEA_CONDUIT_KEY = '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000' as const;
export const OPENSEA_CONDUIT_ADDRESS = '0x1e0049783f008a0085193e00003d00cd54003c71' as const;
export const OPENSEA_FEE_RECIPIENT = '0x0000a26b00c1f0df003000390027140000faa719' as const;
/** Exploited in 2026 on Ethereum; only read, to refuse what would end up in its reach. */
export const PAYMENT_PROCESSOR_V2 = '0x9a1d00bed7cd04bcda516d721a596eb22aac6834' as const;
/** Yuga's SIP-7 signed zones, same addresses on every chain: the first one, and V2, whose orders pin the zone signer in their zoneHash. */
export const SIGNED_ZONE_ADDRESS = '0x036b00de5a611700acc12f00f1f40000001f0000' as const;
export const SIGNED_ZONE_V2_ADDRESS = '0x00000000003d91e50fb5383df887a96ea0852c86' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
export const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex;

export const MAINNET_ID = 1;
export const APECHAIN_ID = 33139;
export const SUPPORTED_CHAINS = [MAINNET_ID, APECHAIN_ID] as const;
export type SupportedChainId = typeof SUPPORTED_CHAINS[number];

export const WRAPPED_NATIVE: Record<number, Address> = {
  [MAINNET_ID]: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  [APECHAIN_ID]: '0x48b62137edfa95a428d35c09e44256a739f6b557',
};

export const NATIVE_SYMBOL: Record<number, string> = { [MAINNET_ID]: 'ETH', [APECHAIN_ID]: 'APE' };
export const WRAPPED_SYMBOL: Record<number, string> = { [MAINNET_ID]: 'WETH', [APECHAIN_ID]: 'WAPE' };

export const OSWIKI_FEE_BPS = 100;
export const APECHAIN_MIN_FEE_BPS = 100;
export const OSWIKI_FEE_RECIPIENT = '0x3a1d5441892ea68e7b0dc79ed849a0f5db0b1504';
export const OSWIKI_FEE_RECIPIENT_APECHAIN = '0x70A5Af9ff16b9C436dBe6C1796930F4e1795abC6';
export const OSWIKI_FEE_COLLECTOR_APECHAIN = '0x9B7F795eA2FD78ae69Ec85592FFa49c29C9C8659';

const OSWIKI_FEE_RECIPIENTS: Record<number, readonly string[]> = {
  [MAINNET_ID]: [OSWIKI_FEE_RECIPIENT],
  [APECHAIN_ID]: [OSWIKI_FEE_RECIPIENT_APECHAIN, OSWIKI_FEE_COLLECTOR_APECHAIN],
};

export function getOswikiFeeRecipient(chainId: number): string {
  return chainId === APECHAIN_ID ? OSWIKI_FEE_RECIPIENT_APECHAIN : OSWIKI_FEE_RECIPIENT;
}

/** Any of the chain's fee recipients: open orders may name either one. */
export function isOswikiFeeRecipient(chainId: number, address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const wanted = address.toLowerCase();
  return OSWIKI_FEE_RECIPIENTS[chainId]?.some(recipient => recipient.toLowerCase() === wanted) ?? false;
}

export function isSupportedChain(chainId: unknown): chainId is SupportedChainId {
  return chainId === MAINNET_ID || chainId === APECHAIN_ID;
}

export const DEFAULT_RPC: Record<SupportedChainId, string> = {
  [MAINNET_ID]: 'https://ethereum-rpc.publicnode.com',
  [APECHAIN_ID]: 'https://rpc.apechain.com/http',
};

export const API_BASE = 'https://api.oswiki.xyz';

export const GONDI_FEE_RECIPIENT = '0x4169447a424ec645f8a24dccfd8328f714dd5562' as const;
export const GONDI_FEE_BPS = 50;

export const OTHERDEED_CONTRACTS: readonly string[] = ['0x34d85c9cdeb23fa97cb08333b511ac86e1c4e258', '0x790b2cf29ed4f310bf7641f013c65d4560d28371'];
