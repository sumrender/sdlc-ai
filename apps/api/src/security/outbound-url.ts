import dns from "node:dns/promises";
import net from "node:net";
import { HttpError } from "../errors.js";

/** DNS lookup signature compatible with `node:dns/promises` `lookup(host, { all: true })`. */
export type OutboundDnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface OutboundUrlOptions {
  /** Strictly for explicit local dev services (e.g. local Ollama in non-ECS dev mode). */
  allowLocalhost?: boolean;
  lookupFn?: OutboundDnsLookupFn;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = (acc * 256 + n) >>> 0;
  }
  return acc;
}

function parseIpv6ToBytes(rawIp: string): Uint8Array | null {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        // Embedded dotted IPv4 is only valid as the trailing 32 bits.
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4ToUint32(tok);
        if (ipv4 === null) return null;
        out.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  let hextets: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const full = parseSide(ip);
    if (!full || full.length !== 8) return null;
    hextets = full;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const h = hextets[i]!;
    bytes[i * 2] = (h >>> 8) & 0xff;
    bytes[i * 2 + 1] = h & 0xff;
  }
  return bytes;
}

function bytesToUint32(b: Uint8Array, offset: number): number {
  return (((b[offset]! << 24) | (b[offset + 1]! << 16) | (b[offset + 2]! << 8) | b[offset + 3]!) >>> 0);
}

function checkIpv4Uint32(ip: number, allowLocalhost: boolean): string | null {
  // Always block link-local / cloud metadata (169.254.0.0/16), unspecified (0.0.0.0/8),
  // multicast (224.0.0.0/4), and reserved/broadcast (240.0.0.0/4).
  if (((ip & 0xffff0000) >>> 0) === 0xa9fe0000) return "link-local/metadata IPv4 address (169.254.0.0/16)";
  if (((ip & 0xff000000) >>> 0) === 0x00000000) return "unspecified IPv4 address (0.0.0.0/8)";
  if (((ip & 0xf0000000) >>> 0) === 0xe0000000) return "multicast IPv4 address (224.0.0.0/4)";
  if (((ip & 0xf0000000) >>> 0) === 0xf0000000) return "reserved IPv4 address (240.0.0.0/4)";

  if (allowLocalhost) return null;

  if (((ip & 0xff000000) >>> 0) === 0x7f000000) return "loopback IPv4 address (127.0.0.0/8)";
  if (((ip & 0xff000000) >>> 0) === 0x0a000000) return "private IPv4 address (10.0.0.0/8)";
  if (((ip & 0xffc00000) >>> 0) === 0x64400000) return "carrier-grade NAT IPv4 address (100.64.0.0/10)";
  if (((ip & 0xfff00000) >>> 0) === 0xac100000) return "private IPv4 address (172.16.0.0/12)";
  if (((ip & 0xffff0000) >>> 0) === 0xc0a80000) return "private IPv4 address (192.168.0.0/16)";

  return null;
}

function isAwsIpv6Metadata(b: Uint8Array): boolean {
  return (
    b[0] === 0xfd &&
    b[1] === 0x00 &&
    b[2] === 0x0e &&
    b[3] === 0xc2 &&
    b[4] === 0 &&
    b[5] === 0 &&
    b[6] === 0 &&
    b[7] === 0 &&
    b[8] === 0 &&
    b[9] === 0 &&
    b[10] === 0 &&
    b[11] === 0 &&
    b[12] === 0 &&
    b[13] === 0 &&
    b[14] === 0x02 &&
    b[15] === 0x54
  );
}

function checkIpv6Bytes(b: Uint8Array, allowLocalhost: boolean): string | null {
  const allZero = b.every((v) => v === 0);
  if (allZero) return "unspecified IPv6 address (::)";

  if (isAwsIpv6Metadata(b)) {
    return "cloud metadata IPv6 address (fd00:ec2::254)";
  }

  // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) {
    return "link-local IPv6 address (fe80::/10)";
  }

  // ff00::/8 multicast
  if (b[0] === 0xff) {
    return "multicast IPv6 address (ff00::/8)";
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  const isV4Mapped =
    b[0] === 0 &&
    b[1] === 0 &&
    b[2] === 0 &&
    b[3] === 0 &&
    b[4] === 0 &&
    b[5] === 0 &&
    b[6] === 0 &&
    b[7] === 0 &&
    b[8] === 0 &&
    b[9] === 0 &&
    b[10] === 0xff &&
    b[11] === 0xff;
  if (isV4Mapped) {
    return checkIpv4Uint32(bytesToUint32(b, 12), allowLocalhost);
  }

  // ::1 loopback (check before ::/96 IPv4-compatible)
  const isLoopback = b.slice(0, 15).every((v) => v === 0) && b[15] === 1;
  if (isLoopback) {
    return allowLocalhost ? null : "loopback IPv6 address (::1)";
  }

  // IPv4-compatible IPv6 (::0:0/96, excluding :: and ::1 handled above)
  const isV4Compat = b.slice(0, 12).every((v) => v === 0);
  if (isV4Compat) {
    return checkIpv4Uint32(bytesToUint32(b, 12), allowLocalhost);
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  const isNat64 =
    b[0] === 0 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.slice(4, 12).every((v) => v === 0);
  if (isNat64) {
    return checkIpv4Uint32(bytesToUint32(b, 12), allowLocalhost);
  }

  // 6to4 prefix (2002::/16) embeds IPv4 in bytes 2..5
  if (b[0] === 0x20 && b[1] === 0x02) {
    const embeddedReason = checkIpv4Uint32(bytesToUint32(b, 2), allowLocalhost);
    if (embeddedReason) return embeddedReason;
  }

  // fc00::/7 unique local address
  if ((b[0]! & 0xfe) === 0xfc) {
    return allowLocalhost ? null : "private IPv6 address (fc00::/7)";
  }

  return null;
}

/**
 * Checks whether a bare IPv4 or IPv6 address string is disallowed for outbound requests.
 * Returns a human-readable reason if blocked, or `null` when allowed.
 */
export function getBlockedIpReason(ip: string, allowLocalhost = false): string | null {
  const clean = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const v4 = parseIpv4ToUint32(clean);
  if (v4 !== null) {
    return checkIpv4Uint32(v4, allowLocalhost);
  }
  const v6 = parseIpv6ToBytes(clean);
  if (v6 !== null) {
    return checkIpv6Bytes(v6, allowLocalhost);
  }
  return "unrecognized IP address";
}

function parseAndValidateSyntax(rawUrl: string, allowLocalhost: boolean): { url: URL; normalizedHost: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, "Invalid outbound URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "Outbound URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "Outbound URL must not contain embedded credentials");
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) {
    throw new HttpError(400, "Outbound URL must include a hostname");
  }
  if (rawHost.includes("%")) {
    throw new HttpError(400, "Outbound URL hostname must not contain a zone identifier");
  }

  const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const normalizedHost = unbracketed.replace(/\.+$/, "");
  if (!normalizedHost) {
    throw new HttpError(400, "Outbound URL must include a hostname");
  }

  if (BLOCKED_METADATA_HOSTS.has(rawHost) || BLOCKED_METADATA_HOSTS.has(normalizedHost)) {
    throw new HttpError(403, `Outbound host "${normalizedHost}" is forbidden`);
  }

  if (!allowLocalhost && (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost"))) {
    throw new HttpError(403, `Outbound host "${normalizedHost}" is forbidden`);
  }

  if (net.isIP(normalizedHost) !== 0) {
    const blockedReason = getBlockedIpReason(normalizedHost, allowLocalhost);
    if (blockedReason) {
      throw new HttpError(403, `Outbound target "${normalizedHost}" is forbidden (${blockedReason})`);
    }
  }

  return { url: parsed, normalizedHost };
}

/**
 * Synchronous literal/syntax validation for outbound URLs (scheme, credentials,
 * metadata hostnames, and literal private/loopback/link-local IP addresses).
 */
export function assertSafeOutboundUrlLiteral(
  rawUrl: string,
  options?: { allowLocalhost?: boolean },
): URL {
  return parseAndValidateSyntax(rawUrl, options?.allowLocalhost === true).url;
}

export interface OutboundResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface SafeOutboundTarget {
  url: URL;
  /** Hostname as validated (lower-cased, unbracketed, no trailing dot). */
  hostname: string;
  /**
   * Addresses that passed validation. Connections MUST be made to one of
   * these (see `safeFetch`) — resolving the hostname again would reopen the
   * DNS-rebinding window between check and use.
   */
  addresses: OutboundResolvedAddress[];
}

/**
 * Validates `rawUrl` and resolves its hostname exactly once, returning the
 * vetted address set so callers can pin the connection to it.
 */
export async function resolveSafeOutboundTarget(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<SafeOutboundTarget> {
  const allowLocalhost = options?.allowLocalhost === true;
  const { url, normalizedHost } = parseAndValidateSyntax(rawUrl, allowLocalhost);

  const literalFamily = net.isIP(normalizedHost);
  if (literalFamily !== 0) {
    return {
      url,
      hostname: normalizedHost,
      addresses: [{ address: normalizedHost, family: literalFamily === 6 ? 6 : 4 }],
    };
  }

  const lookupFn: OutboundDnsLookupFn = options?.lookupFn ?? dns.lookup;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(normalizedHost, { all: true });
  } catch (err) {
    throw new HttpError(
      400,
      `Failed to resolve outbound hostname "${normalizedHost}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new HttpError(400, `Outbound hostname "${normalizedHost}" did not resolve to any address`);
  }

  const vetted: OutboundResolvedAddress[] = [];
  for (const entry of addresses) {
    const blockedReason = getBlockedIpReason(entry.address, allowLocalhost);
    if (blockedReason) {
      throw new HttpError(
        403,
        `Outbound host "${normalizedHost}" resolved to forbidden ${blockedReason} (${entry.address})`,
      );
    }
    vetted.push({ address: entry.address, family: net.isIP(entry.address) === 6 ? 6 : 4 });
  }

  return { url, hostname: normalizedHost, addresses: vetted };
}

/**
 * Validates that `rawUrl` is a safe outbound HTTP(S) target and that its DNS
 * resolution does not point to cloud metadata, loopback, link-local, or private IPs.
 *
 * NOTE: this only validates. A subsequent `fetch(url)` resolves the hostname
 * again, so use `safeFetch` (security/safe-fetch.ts) to make the request.
 */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<URL> {
  return (await resolveSafeOutboundTarget(rawUrl, options)).url;
}
