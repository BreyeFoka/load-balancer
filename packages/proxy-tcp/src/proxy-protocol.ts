import { isIPv6 } from 'node:net';

export interface ProxyProtocolAddresses {
  readonly srcAddress: string;
  readonly srcPort: number;
  readonly dstAddress: string;
  readonly dstPort: number;
}

/**
 * Build a PROXY protocol v1 header (the HAProxy convention).
 *
 * Written to the backend connection before any client bytes, so a backend
 * that understands the protocol sees the real client address instead of the
 * balancer's — otherwise every connection looks like it came from us. `src` is
 * the actual client; `dst` is the balancer's own listening address for that
 * connection, matching how HAProxy/Envoy report it (not the backend's address).
 */
export function proxyProtocolV1Header(addresses: ProxyProtocolAddresses): string {
  const family = isIPv6(addresses.srcAddress) ? 'TCP6' : 'TCP4';
  return `PROXY ${family} ${addresses.srcAddress} ${addresses.dstAddress} ${addresses.srcPort} ${addresses.dstPort}\r\n`;
}
