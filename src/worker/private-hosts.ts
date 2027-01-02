// SPDX-License-Identifier: Apache-2.0
// Which hosts a URL from a publisher must not name: those inside somebody's network,
// where a scanner or a fort that follows the URL would reach what the publisher can't.

/** First address and prefix length of each IPv4 block that isn't public. */
const PRIVATE_V4: readonly (readonly [address: string, prefix: number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // shared address space, also Tailscale's
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, also the metadata services of clouds
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3], // multicast and reserved
];

const LOCAL_NAME = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home\.arpa)$/;

const numberOf = (address: string) => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);

function isPrivateV4(address: string): boolean {
  const value = numberOf(address);
  return PRIVATE_V4.some(([first, prefix]) => {
    const size = 2 ** (32 - prefix);
    return Math.floor(value / size) === Math.floor(numberOf(first) / size);
  });
}

/** Only global unicast (2000::/3) is public, without the tunnels that lead to an IPv4 address inside (6to4 and Teredo). */
function isPrivateV6(address: string): boolean {
  const [first = "", second = ""] = address.split(":");
  const group = parseInt(first || "0", 16);
  const isTunnel = group === 0x2002 || (group === 0x2001 && parseInt(second || "0", 16) === 0);
  return group < 0x2000 || group > 0x3fff || isTunnel;
}

/**
 * Takes the hostname of a parsed URL. The parser has already turned every other way to
 * write an IPv4 address, such as 0x7f.1 or 2130706433, into four decimal numbers.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) return isPrivateV6(host.slice(1, -1));
  return /^\d+(?:\.\d+){3}$/.test(host) ? isPrivateV4(host) : LOCAL_NAME.test(host);
}
