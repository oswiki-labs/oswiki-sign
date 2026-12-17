import type { Address, Hex } from 'viem';
import { SIGNED_ZONE_ADDRESS, SIGNED_ZONE_V2_ADDRESS, ZERO_ADDRESS, ZERO_BYTES32 } from '../constants.js';

export function isSignedZone(zone: unknown): boolean {
  return typeof zone === 'string' && (zone.toLowerCase() === SIGNED_ZONE_ADDRESS || zone.toLowerCase() === SIGNED_ZONE_V2_ADDRESS);
}

/** An order on V2 pins its zone signer, left-padded to 32 bytes; every other order has a zero zoneHash. */
export function isZoneHashFor(zone: string, zoneHash: string): boolean {
  return zone.toLowerCase() === SIGNED_ZONE_V2_ADDRESS
    ? /^0x0{24}[0-9a-fA-F]{40}$/.test(zoneHash) && zoneHash !== ZERO_BYTES32
    : zoneHash === ZERO_BYTES32;
}

/** The zone fields of an order we sign: a zoneHash means V2, without one it is the first zone. */
export function zoneHeader(input: { signedZone?: boolean; zoneHash?: string }): { zone: Address; zoneHash: Hex } {
  if (!input.signedZone) return { zone: ZERO_ADDRESS, zoneHash: ZERO_BYTES32 };
  if (input.zoneHash === undefined) return { zone: SIGNED_ZONE_ADDRESS, zoneHash: ZERO_BYTES32 };
  if (!isZoneHashFor(SIGNED_ZONE_V2_ADDRESS, input.zoneHash)) throw new Error('Invalid zone signer');
  return { zone: SIGNED_ZONE_V2_ADDRESS, zoneHash: input.zoneHash.toLowerCase() as Hex };
}

/** How a preview names the zone of an order: its address, the order type and the signer it pins. */
export function zoneLabel(order: { zone: string; zoneHash: string; orderType: number }): string {
  const signer = order.zone === SIGNED_ZONE_V2_ADDRESS ? `, only with permissions of the zone signer 0x${order.zoneHash.slice(-40)}` : '';
  return `through Yuga's signed zone ${order.zone} (order type ${order.orderType}${signer})`;
}

/** A requirement row names the first zone without a zoneHash, or V2 with the signer its orders pin. */
export function assertZoneRow(row: { zone?: string; zoneHash?: string }, fail: (reason: string) => never): void {
  if (!isSignedZone(row.zone)) fail('unexpected zone');
  const pinned = row.zone!.toLowerCase() === SIGNED_ZONE_V2_ADDRESS;
  if (pinned ? typeof row.zoneHash !== 'string' || !isZoneHashFor(SIGNED_ZONE_V2_ADDRESS, row.zoneHash) : row.zoneHash !== undefined) fail('unexpected zone hash');
}
